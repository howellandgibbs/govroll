import { NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/timing-safe-equal";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { readBillHistory, storedActionRows } from "@/lib/bill-events";
import {
  FIRST_LAW_CONGRESS,
  fetchBillActions,
  fetchLawBillIds,
  isQuotaError,
} from "@/lib/congress-api";
import { parseBillId } from "@/lib/parse-bill-id";
import { recheckStatuses } from "@/lib/recheck-bill-statuses";
import { reconcileStatus } from "@/lib/reconcile-bill-status";
import { reportError } from "@/lib/error-reporting";
import { runWithConcurrency } from "@/lib/concurrency";
import { getCurrentCongress } from "@/lib/momentum";
import {
  LATEST_ACTION_UNREAD,
  REACHED_PRESIDENT,
  ROLL_CALL_UNREAD,
  STATUS_CONTRADICTED,
  STATUS_SETTLED,
} from "@/lib/unread-bill-actions";
import {
  PASSAGE_VOTE_CATEGORIES,
  STATUS_LAG_LOOKBACK_DAYS,
} from "@/lib/ingest-health";

/**
 * GET /api/cron/backfill-bill-actions
 *
 * Rolling refresh of BillAction + reconciliation of Bill.currentStatus.
 *
 * Action history drives the bill-journey timeline on /bills/[id] AND
 * feeds the status reconciliation that fixes GovTrack staleness (the
 * Farm Bill May 2026 class: GovTrack stuck at `reported` while
 * congress.gov shows the House passed the bill).
 *
 * Prior behavior (pre-rewrite): WHERE was `actions: { none: {} }`,
 * which permanently excluded any bill that had ever had any action
 * stored. That made the route a one-shot initial backfill — once a
 * bill had any action, this cron never touched it again, and
 * currentStatus drifted forever. 24 production bills ended up with
 * passage roll calls in our DB but `currentStatus = "reported"`.
 *
 * Current behavior: pick bills that have never been refreshed, OR
 * were refreshed before the cooldown cutoff, OR have a vote or a latest
 * action we haven't read yet, OR are on the official list of laws but not
 * shown as law. Refresh actions, call `reconcileStatus`, write
 * currentStatus/currentStatusDate + latestActionText/Date when the data says
 * so, and ALWAYS stamp lastActionRefreshAt so each pass advances the queue.
 *
 * Protected by CRON_SECRET. Bills with NULL lastActionRefreshAt come
 * first (never refreshed), then oldest refresh, then random tiebreak.
 * Each call is idempotent — fetchBillActions upserts on
 * (billId, actionDate, text).
 */

export const maxDuration = 60;
// No bill starts after this, though ones under way still finish.
const TIMEOUT_MS = 55_000;
// Bills a run reads, all at once. A run is nearly all waiting, because
// Congress.gov takes seconds to put together an answer nobody has asked for in
// the last half hour: at three bills a time, half the runs of late Dec 2026
// went past the limit above.
const BATCH_SIZE = 24;
// How long a run waits for one bill, since it lasts as long as its slowest.
// Most answers take under 10s, but one in a hundred isn't there after 45s. The
// longer wait is for a bill that has moved, whose status is out of date until
// it's read, and for one whose actions fill several pages, sent one by one.
// Keep both under 48s: that's when the client gives up, and a bill it gave up
// on counts as read.
const WAIT_MS = 25_000;
const LONG_WAIT_MS = 45_000;
// A bill we stopped waiting for goes this much further back in the queue. It's
// tried again within a day, not after every other live bill, and one that never
// answers can't hold up the rest.
const LATE_RETRY_HOURS = 24;
// Time to check stored statuses again when the rules change, however long the
// reads took.
const RECHECK_MS = 20_000;
// How long a bill can go without an action refresh before it re-enters
// the pool. 6h is short enough that a chamber vote shows up the same
// day, long enough that the ~5k live bills don't hammer congress.gov.
const REFRESH_COOLDOWN_HOURS = 6;
// A bill whose chamber just passed it in a recorded vote, but whose status
// hasn't caught up, is retried every run instead: Congress.gov often lists
// the passage hours after the roll call (S. 675's 390–31 House vote on Dec
// 9 2026 appeared 15 hours later), and under the 6h cooldown the fix then
// waited up to 6 more hours for the bill's next turn. Under an hour, so the
// hourly run never misses by the few seconds a refresh takes.
const VOTED_RETRY_MINUTES = 45;
// Bills with an unread latest action (see the evidence pass below) get at
// most this many slots per run, so a large backlog drains steadily without
// starving the routine refresh of live bills. Bills that have just reached the
// President, or been signed or vetoed, can take every slot: dozens come at
// once when a Congress ends, and each one's page is out of date until it's
// read.
const EVIDENCE_LIMIT = 10;
// An unread latest action this recent is read whatever it says. Beyond it,
// only a bill past introduction in the current Congress, or one whose latest
// action names a milestone its status hasn't reached, is: thousands of
// long-quiet bills have an unread committee referral that changes nothing.
const UNREAD_ACTION_DAYS = 60;
// Past laws a run may read because Congress.gov's own list of laws has them
// and we don't show them as law (see the law pass below).
const LAW_LIMIT = 5;
// How soon to retry a past Congress's bill whose read failed. Nothing about it
// is changing, and Congress.gov answers some with a 500 every time (three
// Senate bills from 1835, for one), so the 6-hour cooldown would spend a dozen
// slow calls a day on them for good.
const ARCHIVE_RETRY_DAYS = 30;
// Votes and actions from before the windows above are only searched for in
// every third hour's run. Finding them means scanning all ~400k votes and
// matching the text of all ~46k bills, which together took about 12 seconds a
// run on the production database in Dec 2026; the recent ones come from
// indexes in under a second. Nothing new turns up among the old ones, so the
// wait only slows the backlog: over 430 bills then, or five to six days at ten
// per search.
const FULL_SEARCH_EVERY_HOURS = 3;

const BATCH_COLUMNS = {
  id: true,
  billId: true,
  billType: true,
  currentStatus: true,
  latestActionText: true,
  latestActionDate: true,
  lastActionRefreshAt: true,
} as const;

/** A Congress's laws, or none if the list can't be read: it's an extra check,
 *  and comes round again. */
async function readLawList(congress: number): Promise<string[]> {
  try {
    return await fetchLawBillIds(congress, AbortSignal.timeout(20_000));
  } catch (err) {
    console.warn(
      `[backfill-bill-actions] law list for the ${congress}th Congress:`,
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}

/** What `work` gives, or "late" if that takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(request: Request) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const auth = request.headers.get("authorization");
  if (!timingSafeEqualStr(auth, `Bearer ${expected}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  // One API call per bill. Reconcile + Bill.update adds ~50ms, negligible.
  const limit = Math.min(
    30,
    parseInt(url.searchParams.get("limit") ?? String(BATCH_SIZE), 10),
  );
  const tiers = (url.searchParams.get("tiers") ?? "ACTIVE,ADVANCING,STALLED")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const started = Date.now();
  const deadline = started + TIMEOUT_MS;
  const cooldownCutoff = new Date(
    Date.now() - REFRESH_COOLDOWN_HOURS * 60 * 60 * 1000,
  );
  const votedRetryCutoff = new Date(Date.now() - VOTED_RETRY_MINUTES * 60_000);
  // Only votes the ingest-health watchdog still checks get the fast retry.
  // An older mismatch is one the action log can't explain (a vote linked to
  // the wrong stage, say); retrying it every hour would only crowd out the
  // routine pass.
  const recentVoteSince = new Date(
    Date.now() - STATUS_LAG_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
  );

  const unreadActionSince = new Date(
    Date.now() - UNREAD_ACTION_DAYS * 24 * 60 * 60 * 1000,
  );
  const archiveCutoff = new Date(
    Date.now() - ARCHIVE_RETRY_DAYS * 24 * 60 * 60 * 1000,
  );
  const currentCongress = getCurrentCongress();
  const fullSearch =
    new Date(started).getUTCHours() % FULL_SEARCH_EVERY_HOURS === 0;

  type BatchRow = {
    id: number;
    billId: string;
    billType: string;
    currentStatus: string;
    latestActionText: string | null;
    latestActionDate: Date | null;
    lastActionRefreshAt: Date | null;
  };

  // Law pass: bills on Congress.gov's own list of laws that we don't show as
  // law. The passes below go by a bill's latest action, and for some past laws
  // that's a subcommittee referral or a hearing that was printed later, with
  // nothing to say they were signed. One Congress per full search, so all of
  // them come round in under four days. The list is requested here and used
  // after the database searches, which take longer.
  const lawIds = fullSearch
    ? readLawList(
        FIRST_LAW_CONGRESS +
          (Math.floor(started / (FULL_SEARCH_EVERY_HOURS * 3_600_000)) %
            (currentCongress - FIRST_LAW_CONGRESS + 1)),
      )
    : Promise.resolve([]);

  // Priority pass: bills with a recorded vote on passage that isn't in the
  // actions we've stored, so the chamber has acted and we haven't read it.
  // These are the visibly-broken bills (the Farm Bill class). They
  // can be in any tier — `compute-momentum` mis-tiers DEAD/DORMANT
  // bills specifically because their status didn't advance, so the
  // tier filter we use below would hide them from the normal pool.
  // Cap the priority pull so it can't fully starve the routine
  // refresh — we still want fresh bills cycling through. A bill whose
  // vote is recent waits VOTED_RETRY_MINUTES between refreshes; one whose
  // vote is older waits the routine cooldown and a full search. If the vote
  // still isn't there after UNREAD_ACTION_DAYS, it's retried monthly.
  //
  // Votes are grouped into roll calls first and only their bills are looked
  // up. Naming the chambers lets the recent search use the (chamber, votedAt)
  // index.
  const priorityLimit = Math.min(limit, 10);
  const priorityRows = await prisma.$queryRaw<BatchRow[]>`
    SELECT b.id, b."billId", b."billType", b."currentStatus",
           b."latestActionText", b."latestActionDate", b."lastActionRefreshAt"
    FROM (
      SELECT rv."billId", rv.chamber, rv."rollCallNumber",
             MAX(rv."votedAt") AS "votedAt"
      FROM "RepresentativeVote" rv
      WHERE rv.category IN (${Prisma.join(PASSAGE_VOTE_CATEGORIES)})
        ${
          fullSearch
            ? Prisma.empty
            : Prisma.sql`AND rv.chamber IN ('house', 'senate')
                         AND rv."votedAt" >= ${recentVoteSince}`
        }
      GROUP BY rv."billId", rv.chamber, rv."rollCallNumber"
    ) v
    JOIN "Bill" b ON b.id = v."billId"
    WHERE NOT ${STATUS_SETTLED}
      AND (
        b."lastActionRefreshAt" IS NULL
        OR b."lastActionRefreshAt" < ${archiveCutoff}
        OR (
          b."lastActionRefreshAt" < ${cooldownCutoff}
          AND v."votedAt" >= ${unreadActionSince}
        )
        OR (
          b."lastActionRefreshAt" < ${votedRetryCutoff}
          AND v."votedAt" >= ${recentVoteSince}
        )
      )
      AND ${ROLL_CALL_UNREAD}
    GROUP BY b.id
    ORDER BY b."lastActionRefreshAt" ASC NULLS FIRST, MAX(v."votedAt") DESC
    LIMIT ${priorityLimit};
  `;

  // Evidence pass: congress.gov's own latest action — kept fresh on every
  // bill by fetch-bills and refresh-bill-metadata — is one we haven't read
  // (lib/unread-bill-actions), so the status may be behind. This is what
  // catches everything that moves without a roll call: passage by voice vote
  // or unanimous consent, and the President's signature. The routine pool
  // below takes over two weeks to come round to a given bill.
  //
  // Any tier qualifies. Bills imported after they'd already gone quiet were
  // computed DORMANT/DEAD on arrival and so never entered the routine pool:
  // ~1,100 signed laws (the Laken Riley Act and the GENIUS Act among them,
  // ~930 from before 2013) sat at "introduced", tiered DEAD.
  //
  // Reading a bill stores its latest action, which takes it out of this pass
  // until Congress acts again. A read that failed is retried after the
  // routine cooldown, or monthly for a past Congress. Introduced bills go last
  // unless their latest action says they've moved: a referral or a hearing
  // leaves the status where it is.
  const voteIds = priorityRows.map((r) => r.id);
  const evidenceSlots = Math.max(0, limit - priorityRows.length);
  const olderUnread = Prisma.sql`
    OR (
      b."congressNumber" >= ${currentCongress}
      AND b."currentStatus" <> 'introduced'
    )
    OR (
      (
        b."congressNumber" >= ${currentCongress}
        OR b."lastActionRefreshAt" IS NULL
        OR b."lastActionRefreshAt" < ${archiveCutoff}
      )
      AND ${STATUS_CONTRADICTED}
    )`;
  const unreadRows = evidenceSlots
    ? await prisma.$queryRaw<
        (BatchRow & { urgent: boolean; moved: boolean })[]
      >`
        SELECT b.id, b."billId", b."billType", b."currentStatus",
               b."latestActionText", b."latestActionDate",
               b."lastActionRefreshAt",
               (
                 b."latestActionDate" >= ${unreadActionSince}
                 AND ${REACHED_PRESIDENT}
               ) AS urgent,
               (
                 b."currentStatus" <> 'introduced' OR ${STATUS_CONTRADICTED}
               ) AS moved
        FROM "Bill" b
        WHERE NOT ${STATUS_SETTLED}
          AND ${LATEST_ACTION_UNREAD}
          AND (
            b."lastActionRefreshAt" IS NULL
            OR b."lastActionRefreshAt" < ${cooldownCutoff}
          )
          AND (
            b."latestActionDate" >= ${unreadActionSince}
            ${fullSearch ? olderUnread : Prisma.empty}
          )
          ${voteIds.length ? Prisma.sql`AND b.id NOT IN (${Prisma.join(voteIds)})` : Prisma.empty}
        ORDER BY
          urgent DESC,
          moved DESC,
          b."congressNumber" DESC NULLS LAST,
          b."latestActionDate" DESC
        LIMIT ${evidenceSlots};
      `
    : [];
  const evidenceRows = unreadRows.filter(
    (r, i) => r.urgent || i < EVIDENCE_LIMIT,
  );

  const pickedIds = [...voteIds, ...evidenceRows.map((r) => r.id)];
  const lawLimit = Math.min(LAW_LIMIT, Math.max(0, limit - pickedIds.length));
  const listedLaws = await lawIds;
  const lawRows: BatchRow[] =
    lawLimit && listedLaws.length
      ? await prisma.bill.findMany({
          where: {
            billId: { in: listedLaws },
            currentStatus: { not: { startsWith: "enacted_" } },
            id: { notIn: pickedIds },
            OR: [
              { lastActionRefreshAt: null },
              { lastActionRefreshAt: { lt: archiveCutoff } },
            ],
          },
          select: BATCH_COLUMNS,
          take: lawLimit,
        })
      : [];

  const priorityIds = [...pickedIds, ...lawRows.map((r) => r.id)];
  const remainingSlots = Math.max(0, limit - priorityIds.length);

  // Routine pass: bills due for refresh, ordered by NULLS-FIRST and
  // newest-status first. Excludes anything already in the priority
  // batch to avoid double-processing.
  const routineRows = remainingSlots
    ? await prisma.bill.findMany({
        where: {
          momentumTier: { in: tiers },
          currentStatus: { not: { startsWith: "enacted_" } },
          ...(priorityIds.length ? { id: { notIn: priorityIds } } : {}),
          OR: [
            { lastActionRefreshAt: null },
            { lastActionRefreshAt: { lt: cooldownCutoff } },
          ],
        },
        orderBy: [
          { lastActionRefreshAt: { sort: "asc", nulls: "first" } },
          { currentStatusDate: "desc" },
        ],
        select: { ...BATCH_COLUMNS, _count: { select: { actions: true } } },
        take: remainingSlots,
      })
    : [];

  const batch: BatchRow[] = [
    ...priorityRows,
    ...evidenceRows,
    ...lawRows,
    ...routineRows,
  ];

  const waitLonger = new Set(
    [
      ...priorityRows,
      ...evidenceRows.filter((r) => r.moved),
      ...lawRows,
      // Congress.gov sends 250 actions a page.
      ...routineRows.filter((r) => r._count.actions > 200),
    ].map((r) => r.id),
  );

  let processed = 0;
  let unanswered = 0;
  let statusesReconciled = 0;
  let latestActionUpdated = 0;
  let timedOut = false;
  let quotaExhausted = false;
  const errors: Array<{ billId: string; error: string }> = [];

  await runWithConcurrency(batch, BATCH_SIZE, async (b) => {
    if (quotaExhausted) return;
    if (Date.now() >= deadline) {
      timedOut = true;
      return;
    }
    try {
      const parsed = parseBillId(b.billId);
      if (!parsed.congress || !parsed.apiBillType || !parsed.billNumber) {
        errors.push({ billId: b.billId, error: "invalid bill id" });
        // Stamp anyway so we don't loop on this unparseable id.
        await prisma.bill.update({
          where: { id: b.id },
          data: { lastActionRefreshAt: new Date() },
        });
        return;
      }
      const actions = await within(
        waitLonger.has(b.id) ? LONG_WAIT_MS : WAIT_MS,
        fetchBillActions(
          parsed.congress,
          parsed.apiBillType,
          parsed.billNumber,
        ),
      );
      if (actions === "late") {
        const lastTurn = b.lastActionRefreshAt ?? archiveCutoff;
        const later = lastTurn.getTime() + LATE_RETRY_HOURS * 60 * 60 * 1000;
        await prisma.bill.update({
          where: { id: b.id },
          data: { lastActionRefreshAt: new Date(Math.min(later, Date.now())) },
        });
        unanswered++;
        return;
      }

      // Stamp refresh-attempted clock whatever the answer — we're trying to
      // *drain the queue*, not just record successes. A bill that has
      // no congress.gov actions yet shouldn't monopolize the next ten
      // runs as a NULL-first head-of-queue.
      const refreshStamp = { lastActionRefreshAt: new Date() };

      if (!actions || actions.length === 0) {
        await prisma.bill.update({
          where: { id: b.id },
          data: refreshStamp,
        });
        processed++;
        return;
      }

      // Dedupe on (actionDate, text) — congress.gov occasionally
      // returns identical action rows, which would race the
      // (billId, actionDate, text) unique constraint when upserted
      // in parallel.
      const seen = new Set<string>();
      const uniqueActions = actions.filter((a) => {
        if (!a.actionDate || !a.text) return false;
        const key = `${a.actionDate}::${a.text}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      // Insert only the actions we don't have. Most of a bill's history is
      // already stored, and every byte this sends to the database counts
      // against Cloud Run's 1 GB free egress, so one read (inbound, free) plus
      // one insert of the new rows replaces an upsert per action, which
      // re-sent the whole history on every refresh. skipDuplicates covers a
      // concurrent refresh of the same bill.
      const stored = await prisma.billAction.findMany({
        where: { billId: b.id },
        select: {
          actionDate: true,
          text: true,
          actionType: true,
          chamber: true,
        },
      });
      const have = new Set(
        stored.map((s) => `${s.actionDate.getTime()}::${s.text}`),
      );
      const fresh = uniqueActions.filter(
        (a) => !have.has(`${new Date(a.actionDate).getTime()}::${a.text}`),
      );
      if (fresh.length > 0) {
        await prisma.billAction.createMany({
          data: fresh.map((a) => ({
            billId: b.id,
            actionDate: new Date(a.actionDate),
            chamber: a.chamber,
            text: a.text,
            actionType: a.type,
          })),
          skipDuplicates: true,
        });
      }

      // Reconcile currentStatus against the whole log: what we'd stored plus
      // what's new. The bill page reads the same rows, so the two agree, and a
      // short answer from Congress.gov can't take back a step it showed before.
      const correctedStatus = reconcileStatus(
        b.currentStatus,
        b.billType,
        readBillHistory(b.billType, [...fresh, ...storedActionRows(stored)]),
      );

      // Latest action is the newest by actionDate. Even when status
      // doesn't change, latestActionText/Date can advance (e.g. a
      // motion vote on a still-pending bill).
      const latest = uniqueActions.reduce<
        (typeof uniqueActions)[number] | null
      >(
        (acc, a) =>
          !acc || new Date(a.actionDate) > new Date(acc.actionDate) ? a : acc,
        null,
      );

      const billUpdate: {
        lastActionRefreshAt: Date;
        currentStatus?: string;
        currentStatusDate?: Date;
        latestActionText?: string;
        latestActionDate?: Date;
        momentumComputedAt?: null;
      } = { ...refreshStamp };

      if (correctedStatus) {
        billUpdate.currentStatus = correctedStatus;
        // Use the latest action date as the status date — the action
        // that drove the status change is the most relevant timestamp.
        if (latest) {
          billUpdate.currentStatusDate = new Date(latest.actionDate);
        }
        // Tier and score derive from the status. Clearing the watermark
        // puts the bill first in the next hourly compute-momentum run
        // instead of leaving, say, a just-enacted law tiered DEAD until
        // its momentum goes stale on its own (up to ~3 days).
        billUpdate.momentumComputedAt = null;
        statusesReconciled++;
      }

      if (latest) {
        const latestDate = new Date(latest.actionDate);
        // Only write when newer than what's on the row — avoid
        // pointless writes (and avoid clobbering manual fixes if the
        // ingest somehow returns a slightly older latest).
        if (
          !b.latestActionDate ||
          latestDate > b.latestActionDate ||
          (b.latestActionText !== latest.text &&
            latestDate.getTime() === b.latestActionDate.getTime())
        ) {
          billUpdate.latestActionText = latest.text;
          billUpdate.latestActionDate = latestDate;
          latestActionUpdated++;
        }
      }

      await prisma.bill.update({
        where: { id: b.id },
        data: billUpdate,
      });
      processed++;
    } catch (err) {
      // A quota rejection (429) is systemic — every remaining bill will hit
      // it. Stop the batch and DON'T stamp lastActionRefreshAt: stamping
      // would launder a transient throttle into a 6h cooldown for a bill we
      // never actually read. The run fails loudly below; the next scheduled
      // pass resumes once the quota window resets.
      if (isQuotaError(err)) {
        quotaExhausted = true;
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ billId: b.billId, error: msg });
      // Stamp on failure too — a bill that throws on every fetch
      // (deleted, redirected, unparseable congress.gov page) must not
      // monopolize the head of the queue. It'll come back around in
      // REFRESH_COOLDOWN_HOURS, behind everyone we successfully
      // touched in the meantime.
      try {
        await prisma.bill.update({
          where: { id: b.id },
          data: { lastActionRefreshAt: new Date() },
        });
      } catch {
        // best-effort; don't mask the original error
      }
    }
  });

  // Reading bills only corrects the ones we read. When the rules themselves
  // change, this works out every stored status again, once; if its time runs
  // out, the next run carries on where it stopped. The batch above is done by
  // now, so a failure here is reported and doesn't fail the run.
  let recheck = { checked: 0, corrected: 0 };
  try {
    recheck = await recheckStatuses(prisma, Date.now() + RECHECK_MS);
  } catch (err) {
    await reportError(err, {
      route: "GET /api/cron/backfill-bill-actions",
      step: "recheck statuses",
    });
  }

  const remaining = await prisma.bill.count({
    where: {
      momentumTier: { in: tiers },
      currentStatus: { not: { startsWith: "enacted_" } },
      OR: [
        { lastActionRefreshAt: null },
        { lastActionRefreshAt: { lt: cooldownCutoff } },
      ],
    },
  });

  const elapsedMs = Date.now() - started;

  if (quotaExhausted) {
    await reportError(
      new Error(
        "Congress.gov quota exhausted (429) during backfill-bill-actions",
      ),
      { route: "GET /api/cron/backfill-bill-actions", processed },
    );
    return NextResponse.json(
      {
        ok: false,
        error: "congress_quota_exhausted",
        processed,
        unanswered,
        statusesReconciled,
        latestActionUpdated,
        errorCount: errors.length,
        remaining,
        elapsedMs,
      },
      { status: 503 },
    );
  }

  if (errors.length > 0) {
    await reportError(new Error(`Action backfill errors: ${errors.length}`), {
      route: "GET /api/cron/backfill-bill-actions",
      errors: errors.slice(0, 10),
    });
  }

  return NextResponse.json({
    ok: true,
    processed,
    unanswered,
    priorityProcessed: priorityRows.length,
    evidenceProcessed: evidenceRows.length,
    lawsProcessed: lawRows.length,
    fullSearch,
    statusesReconciled,
    statusesRechecked: recheck.checked,
    recheckCorrected: recheck.corrected,
    latestActionUpdated,
    errorCount: errors.length,
    errors: errors.slice(0, 5),
    remaining,
    timedOut,
    elapsedMs,
    elapsedSec: Math.round(elapsedMs / 1000),
  });
}
