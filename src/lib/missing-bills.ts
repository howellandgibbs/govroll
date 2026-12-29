import type { PrismaClient } from "@/generated/prisma/client";
import { fetchBillTextFunction } from "@/scripts/fetch-bill-text";
import { importBill } from "@/scripts/fetch-bills";
import { runWithConcurrency } from "./concurrency";
import {
  fetchBillCount,
  isQuotaError,
  isTransientCongressError,
} from "./congress-api";
import { API_BILL_TYPES, toBillId } from "./parse-bill-id";
import { followedCongresses } from "./stale-bill-content";

/**
 * Finds the bills we lack, by number, and brings them in.
 *
 * fetch-bills reads what Congress.gov says has changed, so a bill it misses
 * comes back only when Congress next touches it, and most bills are never
 * touched again. By Dec 2026 the site was 748 bills short of the 119th
 * Congress, with every health check green.
 *
 * Bills of each type are numbered from 1 and Congress.gov says how many there
 * are, so one we lack shows up as a number we don't have. Not every such number
 * is a bill: some are set aside for a party's leaders, and now and then a later
 * bill is posted before an earlier one.
 *
 * Each comes in with its text. backfill-bill-text gets through four or five new
 * bills a run, so hundreds left to it would take weeks, and hold up the texts of
 * bills introduced meanwhile.
 */

/** Its IngestCursor row: the last time no bill was missing, or the first run if
 *  there hasn't been one. ingest-health checks how long ago that was. */
export const MISSING_BILLS = "backfill-missing-bills";

/** Bills looked up at once. Congress.gov takes several seconds over one that
 *  nobody has asked for lately, and no longer when it gets 24 at a time. */
const CONCURRENCY = 24;

export interface MissingBillsResult {
  /** Bills Congress.gov lists that we still lack, or null if it couldn't say. */
  stillMissing: number | null;
  /** A few of them. */
  examples: string[];
  /** Why some couldn't be brought in. */
  errors: string[];
  created: number;
  /** Numbers set aside, with no bill to bring in. */
  reserved: number;
  /** Numbers Congress.gov has no record of. */
  unlisted: number;
  /** Congress.gov stopped answering, or its hourly quota ran out. */
  upstreamPaused: boolean;
  timedOut: boolean;
}

/**
 * Compare our bills with Congress.gov's lists for every Congress we follow, and
 * import up to `limit` of those we lack. What doesn't fit is left for the next
 * run.
 */
export async function backfillMissingBills(
  db: PrismaClient,
  { limit, deadlineMs }: { limit: number; deadlineMs: number },
): Promise<MissingBillsResult> {
  const signal = AbortSignal.timeout(deadlineMs);
  const result: MissingBillsResult = {
    stillMissing: null,
    examples: [],
    errors: [],
    created: 0,
    reserved: 0,
    unlisted: 0,
    upstreamPaused: false,
    timedOut: false,
  };

  await db.ingestCursor.upsert({
    where: { key: MISSING_BILLS },
    create: { key: MISSING_BILLS, cursor: new Date() },
    update: {},
  });

  const lists = followedCongresses().flatMap((congress) =>
    API_BILL_TYPES.map((type) => ({ congress, type })),
  );
  let counts: number[];
  try {
    counts = await Promise.all(
      lists.map(({ congress, type }) => fetchBillCount(congress, type, signal)),
    );
  } catch (error) {
    if (signal.aborted) return { ...result, timedOut: true };
    if (isTransientCongressError(error)) {
      return { ...result, upstreamPaused: true };
    }
    throw error;
  }

  // Numbers up to our own highest count too, in case Congress.gov's figure comes
  // out too low. The newest Congress first, and in no particular order within it,
  // so a few bills Congress.gov keeps failing on can't hold up the rest.
  const missing = await db.$queryRaw<{ billId: string }[]>`
    SELECT replace(l.id, '#', n::text) AS "billId"
    FROM unnest(
      ${lists.map((l) => l.congress)}::int[],
      ${lists.map((l) => toBillId(l.type, "#", l.congress))}::text[],
      ${counts}::int[]
    ) AS l(congress, id, count)
    CROSS JOIN LATERAL (
      SELECT max(split_part(b."billId", '-', 2)::int) AS highest
      FROM "Bill" b WHERE b."billId" LIKE replace(l.id, '#', '%')
    ) AS ours
    CROSS JOIN LATERAL generate_series(1, greatest(l.count, ours.highest)) AS n
    WHERE NOT EXISTS (
      SELECT 1 FROM "Bill" b WHERE b."billId" = replace(l.id, '#', n::text)
    )
    ORDER BY l.congress DESC, random()
  `;

  const left = new Set(missing.map((b) => b.billId));

  await runWithConcurrency(
    [...left].slice(0, limit),
    CONCURRENCY,
    async (billId) => {
      if (result.upstreamPaused || signal.aborted) return;
      try {
        const outcome = await importBill(billId, signal);
        left.delete(billId);
        result[outcome]++;
        if (outcome === "created") await fetchBillTextFunction(billId, 1, db);
      } catch (error) {
        if (signal.aborted) return;
        if (isQuotaError(error)) {
          result.upstreamPaused = true;
        } else if (result.errors.length < 3) {
          const message = error instanceof Error ? error.message : `${error}`;
          // Prisma puts the reason on the last line.
          const reason = message.trim().split("\n").at(-1);
          result.errors.push(`${billId}: ${reason}`);
        }
      }
    },
  );

  if (left.size === 0) {
    await db.ingestCursor.update({
      where: { key: MISSING_BILLS },
      data: { cursor: new Date() },
    });
  }
  return {
    ...result,
    stillMissing: left.size,
    examples: [...left].slice(0, 5),
    timedOut: signal.aborted,
  };
}
