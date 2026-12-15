import { Prisma } from "@/generated/prisma/client";

/**
 * Which bills Congress has acted on since we last read their action history.
 *
 * fetch-bills keeps every bill's latest action current, but a bill's status
 * only moves when backfill-bill-actions reads its whole history. It used to
 * decide whether that was needed by comparing lastActionRefreshAt with
 * latestActionDate, which is a day with no time, and Congress.gov often posts
 * an action hours or days after the day it's dated. A bill read at 13:00 on
 * Dec 12 2026 counted as up to date with an action dated Dec 12 that wasn't
 * posted yet, so H.R. 1520, the government funding bill, still said "Passed
 * House" three days after it was signed. 76 other bills were behind with it.
 *
 * Comparing the action itself can't miss: Congress.gov's latest action is
 * always one of the rows in the bill's action list, word for word (179 of 179
 * bills checked on Dec 15 2026), so one we haven't stored is one we haven't
 * read. Reading the list stores it. A read that failed leaves it unread, so
 * those are retried too; the old rule counted them as done.
 *
 * backfill-bill-actions uses these to pick what to read, and ingest-health to
 * check that it did. Each is SQL over a "Bill" row aliased `b`.
 */

/** Its latest action isn't in BillAction. */
export const LATEST_ACTION_UNREAD = Prisma.sql`(
  b."latestActionText" IS NOT NULL
  AND b."latestActionDate" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "BillAction" a
    WHERE a."billId" = b.id
      AND a."actionDate" = b."latestActionDate"
      AND a.text = b."latestActionText"
  )
)`;

/** No later action can change its status: it's law, or a resolution every
 *  chamber that votes on it has adopted. */
export const STATUS_SETTLED = Prisma.sql`(
  b."currentStatus" LIKE 'enacted%'
  OR b."currentStatus" IN ('passed_simpleres', 'passed_concurrentres')
)`;

// congress.gov latest-action text that only a later status can explain.
// Terminal: any status short of enacted is behind (veto rows included —
// reconcileStatus decides what the action log supports).
const TERMINAL_EVIDENCE =
  "became (public|private) law|signed by (the )?president|presented to (the )?president|vetoed by (the )?president|pocket vetoed";
// Passage: only contradicts a bill still stored as introduced/reported. The
// House closes a vote with "Motion to reconsider laid on the table", so that's
// the latest action the day a bill passes by voice vote; a failed vote can end
// the same way, which costs one read. "Held at the desk" is the other chamber
// receiving the bill.
const PASSAGE_EVIDENCE =
  "passed/agreed to in (house|senate)|^passed (the )?(house|senate)|received in the (house|senate)|resolution agreed to in (house|senate)|considered,? and agreed to|message on (house|senate) action sent|motion to reconsider laid on the table|^held at the desk";
// The other chamber acting on a bill also means its own chamber passed
// it: a House bill reaches the Senate calendar or a Senate committee
// ("Read twice and referred to the Committee on Finance.") only after
// House passage, and a Senate bill reaches a House committee only after
// Senate passage. "Read twice" is the Senate's own introduction wording
// for its bills, so it counts only against House bills.
const SENATE_ACTING = "\\msenate\\M|^read twice";
const HOUSE_ACTING = "\\mhouse\\M";

/** Its latest action names a milestone its status hasn't reached. */
export const STATUS_CONTRADICTED = Prisma.sql`(
  b."latestActionText" ~* ${TERMINAL_EVIDENCE}
  OR (
    b."currentStatus" IN ('introduced', 'reported')
    AND (
      b."latestActionText" ~* ${PASSAGE_EVIDENCE}
      OR (b."billType" LIKE 'house%' AND b."latestActionText" ~* ${SENATE_ACTING})
      OR (b."billType" LIKE 'senate%' AND b."latestActionText" ~* ${HOUSE_ACTING})
    )
  )
)`;
