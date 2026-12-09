import "dotenv/config";
import { runWithConcurrency } from "../lib/concurrency";
import { fetchBillMetadata, isQuotaError } from "../lib/congress-api";
import { parseBillId } from "../lib/parse-bill-id";
import { createStandalonePrisma } from "../lib/prisma-standalone";

const prisma = createStandalonePrisma();

/** Bills fetched at once, as in backfill-bill-text. */
const CONCURRENCY = 3;

export interface RefreshMetadataResult {
  ok: number;
  failed: number;
  /** The deadline stopped the batch; the rest stay queued for the next run. */
  timedOut: boolean;
}

/**
 * Fast metadata-only refresh. Unlike fetch-bill-text.ts this does NOT download
 * bill XML — it only calls Congress.gov's metadata + summaries endpoints, so
 * each bill takes ~2-3s instead of 5-15s. Safe to run from the cron with a
 * larger batch than fetch-bill-text can sustain.
 *
 * Selection mirrors the other backfill crons (backfill-bill-text,
 * backfill-bill-actions): pick bills that still have a metadata gap — no
 * sponsor, no sponsorBioguideId (older rows have sponsor text but predate the
 * column), or no CRS summary (shortText) — and process the least-recently-
 * refreshed first via `lastMetadataRefreshAt ASC NULLS FIRST`. The
 * `introducedDate DESC` tiebreak surfaces recent legislation first among the
 * never-refreshed bills so the listing page enriches new bills promptly.
 *
 * CRITICAL: every successful Congress.gov call stamps `lastMetadataRefreshAt`,
 * even when the CRS summary is still unpublished. That timestamp is the cursor
 * the NULLS-FIRST ordering rotates on — a processed bill drops to the back of
 * the queue so the cron advances through the whole corpus. A previous version
 * stamped only when a summary arrived; combined with an `ORDER BY sponsor ASC
 * NULLS FIRST` that was dead (zero bills have a null sponsor — ingest fills it
 * at creation), that collapsed to alphabetical-by-sponsor and pinned the cron
 * on the same handful of summary-less territorial-delegate bills every run. It
 * stamped nothing and never advanced, leaving 96% of the corpus permanently
 * unrefreshed. Freshly-introduced bills whose summary is still being drafted
 * are NOT locked out by always stamping: they keep matching the
 * `shortText IS NULL` gap and get retried on a later tick, once the
 * never-refreshed backlog ahead of them has cleared.
 *
 * `deadlineMs` stops new bills from starting once a run has gone that long.
 * When Congress.gov stops answering, each bill takes ~48s to give up (three
 * 15s timeouts plus backoff); without a deadline a batch of 25 ran for 20
 * minutes (Dec 5–7 2026) and held every tick it was in open to its limit.
 */
export async function refreshBillMetadataFunction(
  limit = 25,
  opts: { deadlineMs?: number } = {},
): Promise<RefreshMetadataResult> {
  const started = Date.now();
  const deadlineMs = opts.deadlineMs ?? Number.POSITIVE_INFINITY;

  const bills = await prisma.bill.findMany({
    where: {
      OR: [
        { sponsor: null },
        // Older rows have sponsor *text* but predate the sponsorBioguideId
        // column. Refetch fills in the id so the rep card can match the
        // sponsor to the user's reps.
        { sponsorBioguideId: null },
        // Missing CRS summary — keep it eligible until the summary publishes.
        // No cooldown branch is needed: always-stamping + the NULLS-FIRST
        // cursor below rotate a just-fetched bill to the back of the queue.
        { shortText: null },
      ],
    },
    select: { id: true, billId: true },
    orderBy: [
      { lastMetadataRefreshAt: { sort: "asc", nulls: "first" } },
      { introducedDate: "desc" },
    ],
    take: limit,
  });

  if (bills.length === 0) {
    console.log("[refresh-metadata] no bills need refreshing");
    return { ok: 0, failed: 0, timedOut: false };
  }

  console.log(`[refresh-metadata] refreshing ${bills.length} bills`);
  let ok = 0;
  let failed = 0;
  let timedOut = false;
  let quotaSpent = false;

  await runWithConcurrency(bills, CONCURRENCY, async (bill) => {
    if (quotaSpent) return;
    if (Date.now() - started >= deadlineMs) {
      timedOut = true;
      return;
    }
    const { congress, apiBillType, billNumber } = parseBillId(bill.billId);
    if (!congress || !apiBillType || !billNumber) {
      failed++;
      return;
    }
    try {
      const meta = await fetchBillMetadata(congress, apiBillType, billNumber);
      if (!meta) {
        failed++;
        return;
      }
      await prisma.bill.update({
        where: { id: bill.id },
        data: {
          sponsor: meta.sponsor,
          sponsorBioguideId: meta.sponsorBioguideId,
          cosponsorCount: meta.cosponsorCount,
          cosponsorPartySplit: meta.cosponsorPartySplit,
          policyArea: meta.policyArea,
          latestActionText: meta.latestActionText,
          latestActionDate: meta.latestActionDate
            ? new Date(meta.latestActionDate)
            : null,
          shortText: meta.shortText,
          popularTitle: meta.popularTitle,
          displayTitle: meta.displayTitle,
          shortTitle: meta.shortTitle,
          // Always stamp — see the CRITICAL note on the function above. This is
          // the cursor the NULLS-FIRST ordering rotates on, so a bill that
          // fetched OK but still lacks a summary moves to the back of the queue
          // instead of re-running every tick. It stays eligible (shortText is
          // still null) and gets retried once the backlog ahead of it clears.
          lastMetadataRefreshAt: new Date(),
        },
      });
      ok++;
    } catch (e) {
      // A 429 means the shared Congress.gov key's hourly quota is spent. Every
      // remaining bill in this batch would 429 too, so stop cleanly and let the
      // next run resume once the window resets — don't burn the batch
      // (or page) hammering a spent key. These bills stay eligible, so no
      // progress is lost.
      if (isQuotaError(e)) {
        if (!quotaSpent) {
          console.warn(
            `[refresh-metadata] Congress.gov 429 (quota) after ${ok} bills — stopping batch early; resumes next run`,
          );
        }
        quotaSpent = true;
        return;
      }
      failed++;
      console.warn(
        `[refresh-metadata] ${bill.billId} failed:`,
        (e as Error).message,
      );
    }
  });

  console.log(
    `[refresh-metadata] done — ${ok} ok, ${failed} failed${timedOut ? " (deadline reached; the rest resume next run)" : ""}`,
  );
  return { ok, failed, timedOut };
}

// CLI invocation
if (require.main === module) {
  const limit = parseInt(process.argv[2] || "25", 10);
  refreshBillMetadataFunction(limit)
    .catch((e) => {
      console.error(e);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
