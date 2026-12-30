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
 * A recorded vote is the other thing that tells us a bill has moved, and the
 * log names it by number, so it's checked the same way (ROLL_CALL_UNREAD).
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

/**
 * A recorded vote on the bill, aliased `v`, that the stored actions don't
 * mention. Each chamber's clerk ends the action with the vote's number: "(Roll
 * no. 383)" in the House, "Record Vote Number: 333" in the Senate. The number
 * and the day matched for every passage vote we store (558 of 558 checked on
 * Dec 28 2026). The day is compared too because numbers start again each year,
 * loosely because votedAt is Eastern time in UTC fields.
 *
 * This used to compare the vote with currentStatusDate, which a new bill gets
 * from its latest action. H.R. 249 was imported months after the House passed
 * it 362–50, with a later date than the vote, so it stayed "introduced".
 */
export const ROLL_CALL_UNREAD = Prisma.sql`(
  v."rollCallNumber" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "BillAction" a
    WHERE a."billId" = b.id
      AND a."actionDate" BETWEEN v."votedAt" - INTERVAL '2 days'
                             AND v."votedAt" + INTERVAL '2 days'
      AND a.text ~* (
        CASE v.chamber
          WHEN 'senate' THEN 'record vote (number|no):? ?'
          ELSE 'roll no\\.? ?'
        END || v."rollCallNumber" || '\\M'
      )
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
// reconcileStatus decides what the action log supports). Before the 97th
// Congress a law's row reads "Public law 93-44.", without "became".
const TERMINAL_EVIDENCE =
  "became (public|private) law|^(public|private) law|signed by (the )?president|presented to (the )?president|vetoed by (the )?president|pocket vetoed";
// Passage: only contradicts a bill still stored as introduced/reported. The
// House closes a vote with "Motion to reconsider laid on the table", so that's
// the latest action the day a bill passes by voice vote; a failed vote can end
// the same way, which costs one read. "Held at the desk" is the other chamber
// receiving the bill. "H. Res. 668 is considered passed House" is a resolution
// adopted by the terms of another one, without a vote of its own. A title is
// amended and the clerk's corrections authorized right after a bill passes, and
// "See H.R. 5376" sends a bill's readers to the one that carried it on.
const PASSAGE_EVIDENCE =
  "passed/agreed to in (house|senate)|^passed (the )?(house|senate)|considered passed (the )?(house|senate)|received in the (house|senate)|resolution agreed to in (house|senate)|considered,? and agreed to|message on (house|senate) action sent|motion to reconsider laid on the table|^held at the desk|failed of passage|failed by (the yeas|recorded|voice)|^the title of the measure was amended|^the clerk was authorized to correct|^(for further action )?see ";
// The other chamber acting on a bill also means its own chamber passed
// it: a House bill reaches the Senate calendar or a Senate committee
// ("Read twice and referred to the Committee on Finance.") only after
// House passage, and a Senate bill reaches a House committee only after
// Senate passage. "Read twice" is the Senate's own introduction wording
// for its bills, so it counts only against House bills. So does the number of
// a printed Senate hearing, "S.Hrg. 117-741", which is often all a bill's
// latest action gives: the Infrastructure Act of 2021 was "introduced" and DEAD
// because of one. The rest is each chamber's own wording for its hearings,
// reports and calendars. Not every "Committee on …" is the Senate's: "Committee
// on Rules discharged" is a House row about a House bill.
const SENATE_ACTING =
  "\\msenat(e|ors?)\\M|^read twice|\\mS\\. ?Hrg\\.|^committee on .*(hearings held|ordered to be reported)|^returned to the calendar";
const HOUSE_ACTING =
  "\\mhouse\\M|\\mH\\. ?Rept\\.|^referred to the subcommittee on|^(sub)?committee (hearings|consideration)|^ordered to be reported|^placed on the union calendar";
// A chamber turning its own bill down or setting it aside, in the words
// failure() in bill-events reads. S. 9 went quiet before we first read action
// histories: the Senate refused to take it up in March 2025, and in December
// 2026 its page still said "Introduced".
const DEFEAT_EVIDENCE =
  "^on motion to table( the (measure|resolution|bill))? agreed to|^laid on the table|\\mis laid on the table|\\mbe laid on the table\\. agreed to|^indefinitely postponed|\\mcloture\\M.*\\mnot invoked";

/** Its latest action is the end of the road: with the President, signed,
 *  vetoed or law. */
export const REACHED_PRESIDENT = Prisma.sql`(
  b."latestActionText" ~* ${TERMINAL_EVIDENCE}
)`;

/** Its latest action names a milestone its status hasn't reached. */
export const STATUS_CONTRADICTED = Prisma.sql`(
  ${REACHED_PRESIDENT}
  OR (
    b."currentStatus" IN ('introduced', 'reported')
    AND (
      b."latestActionText" ~* ${PASSAGE_EVIDENCE}
      OR b."latestActionText" ~* ${DEFEAT_EVIDENCE}
      OR (b."billType" LIKE 'house%' AND b."latestActionText" ~* ${SENATE_ACTING})
      OR (b."billType" LIKE 'senate%' AND b."latestActionText" ~* ${HOUSE_ACTING})
    )
  )
)`;
