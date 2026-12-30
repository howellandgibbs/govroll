import { NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/timing-safe-equal";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { reportError } from "@/lib/error-reporting";
import { CRON_JOBS, TICK_ROW } from "@/lib/cron-schedule";
import {
  evaluateIngestHealth,
  evaluateRollCalls,
  evaluateScheduler,
  evaluateCronJobs,
  evaluateCronBudget,
  evaluateBillStatusLag,
  evaluateUnreadActions,
  evaluateBillContentLag,
  evaluateMissingBills,
  CONTENT_LAG_LOOKBACK_DAYS,
  CURSOR_STALE_HOURS,
  BACKFILL_STALE_HOURS,
  ROLL_CALL_LOOKBACK_DAYS,
  ROLL_CALL_MATCH_DAYS,
  PRE_PASSAGE_STATUSES,
  PASSAGE_VOTE_CATEGORIES,
  STATUS_LAG_LOOKBACK_DAYS,
  UNREAD_ACTION_LOOKBACK_DAYS,
  type CursorSignal,
  type BackfillSignal,
  type CongressActionSignal,
  type CronJobSignal,
  type PassageVoteSignal,
  type UnreadActionSignal,
} from "@/lib/ingest-health";
import { MISSING_BILLS } from "@/lib/missing-bills";
import { STATUS_RULES } from "@/lib/recheck-bill-statuses";
import {
  LATEST_ACTION_UNREAD,
  ROLL_CALL_UNREAD,
  STATUS_CONTRADICTED,
  STATUS_SETTLED,
} from "@/lib/unread-bill-actions";

const MS_PER_DAY = 86_400_000;

/** Action text that names a roll call: the Senate's, then the House's. */
const NAMES_ROLL_CALL = [
  { contains: "Record Vote Number" },
  { contains: "(Roll no.", mode: "insensitive" },
] satisfies Prisma.StringFilter[];

/**
 * GET /api/cron/ingest-health
 *
 * Freshness watchdog for the ingest fleet. The Congress.gov crons now stop
 * cleanly on a transient 429 (no longer paging), so the remaining real risks
 * are a SUSTAINED stall — a cron that stopped running or is chronically
 * quota-blocked — a SILENT zero-progress run (the #139 class), and a vote
 * source that answers but has stopped publishing. None surfaces as a failed
 * request, so this watchdog inspects the durable evidence instead: cursor
 * `updatedAt`, backfill progress stamps, and roll calls Congress.gov recorded
 * that RepresentativeVote lacks. See lib/ingest-health for why those signals
 * are weekend- and recess-proof.
 *
 * It also checks the scheduler (the 5-minute /api/cron/tick and each job's
 * CronJob row, plus the fleet's month-to-date Cloud Run time) and the outcome
 * the pipeline exists for: a bill whose chamber passed it in a recorded vote
 * still showing an earlier status a day later, a bill whose latest action we
 * haven't read, a bill that moved still showing the title, summary and text we
 * read before it did, or a bill Congress.gov lists that we don't have.
 *
 * Emits at most one alert per run while a breach persists (reportError dedupes
 * within 5 min and rate-limits to 10/hr), so a genuine multi-hour outage nags
 * about once an hour instead of spamming. Always returns 200 — the watchdog
 * succeeding while it reports an unhealthy fleet is not itself a failure.
 *
 * Protected by CRON_SECRET. The tick runs it hourly after the status chain;
 * GitHub Actions also runs it on its own schedule, from outside, so a dead
 * tick still pages.
 */

export const maxDuration = 60;

export async function GET(request: Request) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    console.error("CRON_SECRET is not configured");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const auth = request.headers.get("authorization");
  if (!timingSafeEqualStr(auth, `Bearer ${expected}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const now = new Date();
    const actionsSince = new Date(
      now.getTime() - ROLL_CALL_LOOKBACK_DAYS * MS_PER_DAY,
    );
    const statusLagSince = new Date(
      now.getTime() - STATUS_LAG_LOOKBACK_DAYS * MS_PER_DAY,
    );
    const [
      cursorRows,
      metaAgg,
      metaBacklog,
      latestActions,
      actionHistory,
      rollCalls,
      cronRows,
      passageVotes,
      unreadActions,
      movedBills,
    ] = await Promise.all([
      prisma.ingestCursor.findMany(),
      prisma.bill.aggregate({ _max: { lastMetadataRefreshAt: true } }),
      // The refresh-metadata cron's exact eligibility gap. shortText is null for
      // most bills (CRS summarizes few), so this is ~always > 0 — which makes
      // the paired freshness check below a pure "is the cron still advancing?"
      // signal, exactly the #139 silent-stall detector.
      prisma.bill.count({
        where: {
          OR: [
            { sponsor: null },
            { sponsorBioguideId: null },
            { shortText: null },
          ],
        },
      }),
      // Roll calls Congress.gov has recorded, read from action text the
      // pipeline already stores — no Congress.gov calls of our own. A bill's
      // latest action is current (fetch-bills, every 3h) but holds one vote;
      // its action history holds them all but is re-fetched only now and then.
      prisma.bill.findMany({
        where: {
          latestActionDate: { gte: actionsSince },
          OR: NAMES_ROLL_CALL.map((latestActionText) => ({ latestActionText })),
        },
        select: {
          billId: true,
          latestActionText: true,
          latestActionDate: true,
        },
      }),
      prisma.billAction.findMany({
        where: {
          actionDate: { gte: actionsSince },
          OR: NAMES_ROLL_CALL.map((text) => ({ text })),
        },
        select: {
          actionDate: true,
          text: true,
          bill: { select: { billId: true } },
        },
      }),
      // One row per stored roll call. Served by the (chamber, votedAt) index;
      // chamber is stored lowercase.
      prisma.representativeVote.groupBy({
        by: ["chamber", "rollCallNumber", "votedAt"],
        where: {
          chamber: { in: ["house", "senate"] },
          votedAt: {
            gte: new Date(
              actionsSince.getTime() - ROLL_CALL_MATCH_DAYS * MS_PER_DAY,
            ),
          },
        },
      }),
      prisma.cronJob.findMany(),
      // Recent passage-deciding roll calls that a bill's stored actions don't
      // mention, or that its status predates, with tallies so the evaluator can
      // tell passed from failed. The "+ 1 day" is slack: Congress.gov dates the
      // status action by day, the roll call by minute.
      prisma.$queryRaw<
        Array<
          Omit<PassageVoteSignal, "yea" | "nay"> & { yea: bigint; nay: bigint }
        >
      >`
        SELECT b."billId", b."currentStatus", b."lastActionRefreshAt",
               v.chamber, v."rollCallNumber", v.category, v."votedAt",
               v.yea, v.nay, ${ROLL_CALL_UNREAD} AS unread
        FROM (
          SELECT rv."billId", rv.chamber, rv."rollCallNumber", rv.category,
                 min(rv."votedAt") AS "votedAt",
                 count(*) FILTER (WHERE rv.vote IN ('Yea', 'Aye')) AS yea,
                 count(*) FILTER (WHERE rv.vote IN ('Nay', 'No')) AS nay
          FROM "RepresentativeVote" rv
          WHERE rv.category IN (${Prisma.join(PASSAGE_VOTE_CATEGORIES)})
            AND rv."votedAt" >= ${statusLagSince}
          GROUP BY rv."billId", rv.chamber, rv."rollCallNumber", rv.category
        ) v
        JOIN "Bill" b ON b.id = v."billId"
        WHERE NOT ${STATUS_SETTLED}
          AND (
            ${ROLL_CALL_UNREAD}
            OR (
              b."currentStatus" IN (${Prisma.join(PRE_PASSAGE_STATUSES)})
              AND v."votedAt" > b."currentStatusDate" + INTERVAL '1 day'
            )
          )
      `,
      // Bills whose latest action we haven't read, so their status may be
      // behind: the ones backfill-bill-actions reads first.
      prisma.$queryRaw<UnreadActionSignal[]>`
        SELECT b."billId", b."currentStatus", b."latestActionText",
               b."latestActionDate", b."congressUpdatedAt",
               b."lastActionRefreshAt"
        FROM "Bill" b
        WHERE b."latestActionDate" >= ${new Date(
          now.getTime() - UNREAD_ACTION_LOOKBACK_DAYS * MS_PER_DAY,
        )}
          AND NOT ${STATUS_SETTLED}
          AND (b."currentStatus" <> 'introduced' OR ${STATUS_CONTRADICTED})
          AND ${LATEST_ACTION_UNREAD}
      `,
      // Bills whose status changed recently, with when we last read them.
      prisma.bill.findMany({
        where: {
          currentStatus: { not: "introduced" },
          currentStatusDate: {
            gte: new Date(
              now.getTime() - CONTENT_LAG_LOOKBACK_DAYS * MS_PER_DAY,
            ),
          },
        },
        select: {
          billId: true,
          currentStatus: true,
          currentStatusDate: true,
          lastActionRefreshAt: true,
          contentReadAt: true,
        },
      }),
    ]);

    const updatedByKey = new Map(cursorRows.map((r) => [r.key, r.updatedAt]));
    const cursors: CursorSignal[] = Object.entries(CURSOR_STALE_HOURS).map(
      ([key, maxStaleHours]) => ({
        key,
        updatedAt: updatedByKey.get(key) ?? null,
        maxStaleHours,
      }),
    );

    const backfills: BackfillSignal[] = [
      {
        name: "refresh-bill-metadata",
        backlog: metaBacklog,
        lastProgressAt: metaAgg._max.lastMetadataRefreshAt ?? null,
        maxStaleHours: BACKFILL_STALE_HOURS,
      },
    ];

    const actions: CongressActionSignal[] = [
      ...latestActions.flatMap((b) =>
        b.latestActionText && b.latestActionDate
          ? [
              {
                billId: b.billId,
                actionDate: b.latestActionDate,
                text: b.latestActionText,
              },
            ]
          : [],
      ),
      ...actionHistory.map((a) => ({
        billId: a.bill.billId,
        actionDate: a.actionDate,
        text: a.text,
      })),
    ];
    const stored = rollCalls.flatMap(({ chamber, rollCallNumber, votedAt }) =>
      chamber && rollCallNumber != null && votedAt
        ? [{ chamber, rollCallNumber, votedAt }]
        : [],
    );

    const cronByName = new Map(cronRows.map((r) => [r.name, r]));
    const tick = cronByName.get(TICK_ROW);
    const jobs: CronJobSignal[] = CRON_JOBS.flatMap((spec) => {
      const row = cronByName.get(spec.name);
      return row ? [{ ...row, everyMinutes: spec.everyMinutes }] : [];
    });
    const votes: PassageVoteSignal[] = passageVotes.map((v) => ({
      ...v,
      yea: Number(v.yea),
      nay: Number(v.nay),
    }));

    const breaches = [
      ...evaluateIngestHealth({ now, cursors, backfills }),
      ...evaluateRollCalls("house", { now, actions, stored }),
      ...evaluateRollCalls("senate", { now, actions, stored }),
      ...evaluateScheduler(now, tick?.lastStartedAt ?? null),
      ...evaluateCronJobs(now, jobs),
      ...evaluateCronBudget(
        now,
        tick?.periodStart ?? null,
        tick?.periodBusySeconds ?? 0,
      ),
      ...evaluateBillStatusLag(now, votes),
      ...evaluateUnreadActions(now, unreadActions),
      ...evaluateBillContentLag(
        now,
        movedBills,
        updatedByKey.get(STATUS_RULES) ?? null,
      ),
      ...evaluateMissingBills(
        now,
        cursorRows.find((r) => r.key === MISSING_BILLS)?.cursor ?? null,
        cronByName.get(MISSING_BILLS)?.lastResponse ?? null,
      ),
    ];

    if (breaches.length > 0) {
      const summary = breaches
        .map((b) => `- ${b.pipeline}: ${b.detail}`)
        .join("\n");
      console.warn(
        `[ingest-health] ${breaches.length} breach(es):\n${summary}`,
      );
      // Await so a fire-and-forget alert isn't frozen by the function returning
      // before the Resend fetch resolves (same gotcha as the other crons).
      await reportError(new Error(`Ingest pipeline(s) stalled:\n${summary}`), {
        context: "ingest-health watchdog",
        breaches,
      });
    }

    return NextResponse.json({
      ok: true,
      healthy: breaches.length === 0,
      breaches,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[ingest-health] check failed:`, msg);
    await reportError(error instanceof Error ? error : new Error(msg), {
      context: "ingest-health cron",
    });
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
