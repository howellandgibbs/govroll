import "dotenv/config";
import { createStandalonePrisma } from "../lib/prisma-standalone";
import {
  computeMomentum,
  deathAtCongressEnd,
  getCurrentCongress,
  isImminentFloorAction,
  isMajorAction,
  stoppedByCongressEnd,
  type DeathReason,
  type MomentumTier,
} from "../lib/momentum";

const prisma = createStandalonePrisma();

const DAY_MS = 86_400_000;

// Hard wall-clock budget for one cron invocation. The route caps maxDuration
// at 60s; we bail at 45s (checked between update chunks) and return what we
// processed, leaving margin to flush the response. Bailing early is safe: the
// per-bill momentumComputedAt watermark means the next run resumes with the
// bills we didn't reach (they sort first), so no progress is lost. Without
// this, a large stale backlog could run the function unbounded until Vercel
// kills it mid-flight — surfacing as a curl timeout in the GitHub Actions
// ingest job.
const DEADLINE_MS = 45_000;

// How many of an ended Congress's bills one run may close (see below). The
// 119th leaves about 1,800 in the live feed, so they all go in the first run.
const CLOSE_LIMIT = 3000;

/**
 * When a Congress ends, every bill it left unfinished dies at once, but the
 * pass below takes most of a week to come round to them all. Until then the
 * feed would list ~1,800 dead bills as live. The rule is one line, so apply it
 * to them in bulk, most prominent first. A run that finds none costs one query.
 */
async function closeEndedCongress(
  now: Date,
  currentCongress: number,
): Promise<number> {
  const open = await prisma.bill.findMany({
    where: {
      congressNumber: { lt: currentCongress },
      momentumTier: { in: ["ADVANCING", "ACTIVE", "STALLED", "DORMANT"] },
    },
    select: { id: true, currentStatus: true, congressNumber: true },
    orderBy: { momentumScore: { sort: "desc", nulls: "last" } },
    take: CLOSE_LIMIT,
  });
  const byReason = new Map<DeathReason, number[]>();
  for (const b of open) {
    // Still with the President, or finished and due a new score below.
    if (!stoppedByCongressEnd(b.currentStatus, b.congressNumber, now)) continue;
    const reason = deathAtCongressEnd(b.currentStatus);
    byReason.set(reason, [...(byReason.get(reason) ?? []), b.id]);
  }
  let closed = 0;
  for (const [deathReason, ids] of byReason) {
    const { count } = await prisma.bill.updateMany({
      where: { id: { in: ids } },
      data: {
        momentumTier: "DEAD",
        momentumScore: 0,
        deathReason,
        momentumComputedAt: now,
      },
    });
    closed += count;
  }
  if (closed > 0) {
    console.log(`[momentum] closed ${closed} bills of ended Congresses`);
  }
  return closed;
}

/**
 * Recomputes the momentum signal on Bill. Pulls only the fields needed, and
 * processes a bounded batch per invocation so a single run stays well under
 * the route's 60s cap.
 *
 * Run modes:
 *   - Default: incremental. Processes bills whose momentum is stale (>20h old)
 *     or never computed, plus all bills that had any activity in the last 7d,
 *     oldest-computed first. Resumable across runs via the momentumComputedAt
 *     watermark — a run that bails at DEADLINE_MS just leaves the rest for the
 *     next invocation.
 *   - `full`: recomputes every bill. Use after deploying a scoring change.
 */
export async function computeMomentumFunction(
  limit = 600,
  mode: "incremental" | "full" = "incremental",
): Promise<{
  ok: number;
  failed: number;
  processed: number;
  timedOut: boolean;
  closed: number;
}> {
  const now = new Date();
  const currentCongress = getCurrentCongress(now);
  const closed = await closeEndedCongress(now, currentCongress);

  const staleCutoff = new Date(now.getTime() - 20 * 3600_000);
  const recentActivityCutoff = new Date(now.getTime() - 7 * DAY_MS);
  const sevenDaysAgo = recentActivityCutoff;
  const fourteenDaysAgo = new Date(now.getTime() - 14 * DAY_MS);
  const oneYearAgo = new Date(now.getTime() - 365 * DAY_MS);

  const where =
    mode === "full"
      ? {}
      : {
          OR: [
            { momentumComputedAt: null },
            { momentumComputedAt: { lt: staleCutoff } },
            { latestActionDate: { gte: recentActivityCutoff } },
          ],
        };

  const bills = await prisma.bill.findMany({
    where,
    select: {
      id: true,
      billId: true,
      currentStatus: true,
      currentStatusDate: true,
      latestActionDate: true,
      congressNumber: true,
      cosponsorCount: true,
      cosponsorPartySplit: true,
      _count: {
        select: {
          votes: true,
          publicVotes: true,
          comments: true,
          textVersions: true,
        },
      },
      textVersions: {
        where: { isSubstantive: true },
        select: { id: true },
      },
    },
    // Prioritize never-computed bills, then oldest-first so recently-touched
    // bills get recomputed before the stale pile.
    orderBy: [
      { momentumComputedAt: { sort: "asc", nulls: "first" } },
      { latestActionDate: { sort: "desc", nulls: "last" } },
    ],
    take: limit,
  });

  if (bills.length === 0) {
    console.log("[momentum] nothing to compute");
    return { ok: 0, failed: 0, processed: 0, timedOut: false, closed };
  }

  const billDbIds = bills.map((b) => b.id);

  // Bulk-fetch action history for the batch. We classify each row in JS so
  // the rules stay in one place (momentum.ts) instead of being duplicated as
  // SQL ILIKE patterns. 365d window matches the LONG_SILENCE override —
  // anything older won't matter to a live bill.
  const actions = await prisma.billAction.findMany({
    where: {
      billId: { in: billDbIds },
      actionDate: { gte: oneYearAgo },
    },
    select: {
      billId: true,
      actionDate: true,
      text: true,
      actionType: true,
    },
  });

  const latestMajorByBill = new Map<number, Date>();
  const imminentBills = new Set<number>();
  for (const a of actions) {
    if (isMajorAction(a.text, a.actionType)) {
      const prev = latestMajorByBill.get(a.billId);
      if (!prev || prev < a.actionDate) {
        latestMajorByBill.set(a.billId, a.actionDate);
      }
    }
    if (
      a.actionDate >= fourteenDaysAgo &&
      isImminentFloorAction(a.text, a.actionType)
    ) {
      imminentBills.add(a.billId);
    }
  }

  // 7-day civic engagement velocity: publicVotes + comments only. Excludes
  // representative roll-call votes since those happen on Congress's
  // schedule and would muddle "user attention just spiked."
  const [recentVoteRows, recentCommentRows] = await Promise.all([
    prisma.vote.groupBy({
      by: ["billId"],
      where: { billId: { in: billDbIds }, votedAt: { gte: sevenDaysAgo } },
      _count: { _all: true },
    }),
    prisma.comment.groupBy({
      by: ["billId"],
      where: { billId: { in: billDbIds }, date: { gte: sevenDaysAgo } },
      _count: { _all: true },
    }),
  ]);
  const recentEngagementByBill = new Map<number, number>();
  for (const v of recentVoteRows) {
    recentEngagementByBill.set(
      v.billId,
      (recentEngagementByBill.get(v.billId) ?? 0) + v._count._all,
    );
  }
  for (const c of recentCommentRows) {
    recentEngagementByBill.set(
      c.billId,
      (recentEngagementByBill.get(c.billId) ?? 0) + c._count._all,
    );
  }

  console.log(
    `[momentum] computing ${bills.length} bills (mode=${mode}, congress=${currentCongress}, ${actions.length} actions, ${imminentBills.size} imminent)`,
  );

  // Batch the updates. Prisma doesn't offer a typed bulk-update with per-row
  // values, so we issue them in parallel-ish chunks.
  const CHUNK = 50;
  let ok = 0;
  let failed = 0;
  let timedOut = false;
  const tierCounts = new Map<MomentumTier | "ENACTED", number>();

  for (let i = 0; i < bills.length; i += CHUNK) {
    // Bail before the 60s cap, leaving margin to flush the response. The
    // bills we didn't reach keep their old momentumComputedAt and sort first
    // on the next run, so progress resumes rather than restarts.
    if (Date.now() - now.getTime() > DEADLINE_MS) {
      timedOut = true;
      break;
    }
    const chunk = bills.slice(i, i + CHUNK);
    const results = await Promise.allSettled(
      chunk.map(async (bill) => {
        const latestMajor = latestMajorByBill.get(bill.id) ?? null;
        const hasImminent = imminentBills.has(bill.id);
        const recentCivic = recentEngagementByBill.get(bill.id) ?? 0;

        const result = computeMomentum(
          {
            billId: bill.billId,
            currentStatus: bill.currentStatus,
            congressNumber: bill.congressNumber,
            latestActionDate: bill.latestActionDate,
            latestMajorActionDate: latestMajor,
            currentStatusDate: bill.currentStatusDate,
            cosponsorCount: bill.cosponsorCount,
            cosponsorPartySplit: bill.cosponsorPartySplit,
            substantiveVersions: bill.textVersions.length,
            engagementCount:
              bill._count.votes +
              bill._count.publicVotes +
              bill._count.comments,
            recentCivicEngagementCount: recentCivic,
            hasImminentFloorAction: hasImminent,
          },
          currentCongress,
          now,
        );

        tierCounts.set(result.tier, (tierCounts.get(result.tier) ?? 0) + 1);

        await prisma.bill.update({
          where: { id: bill.id },
          data: {
            momentumScore: result.score,
            momentumTier: result.tier,
            daysSinceLastAction: result.daysSinceLastAction,
            deathReason: result.deathReason,
            momentumComputedAt: now,
            latestMajorActionDate: latestMajor,
            hasImminentFloorAction: hasImminent,
          },
        });
      }),
    );

    for (const r of results) {
      if (r.status === "fulfilled") ok++;
      else {
        failed++;
        console.warn("[momentum] update failed:", r.reason);
      }
    }
  }

  const tierSummary = Array.from(tierCounts.entries())
    .map(([t, c]) => `${t}=${c}`)
    .join(" ");
  console.log(
    `[momentum] done — ${ok} ok, ${failed} failed${
      timedOut ? ` (timed out at ${ok + failed}/${bills.length})` : ""
    } [${tierSummary}]`,
  );
  return { ok, failed, processed: ok + failed, timedOut, closed };
}

if (require.main === module) {
  const mode = (process.argv[2] === "full" ? "full" : "incremental") as
    | "incremental"
    | "full";
  const limit = parseInt(process.argv[3] || "2000", 10);
  computeMomentumFunction(limit, mode)
    .catch((e) => {
      console.error(e);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
