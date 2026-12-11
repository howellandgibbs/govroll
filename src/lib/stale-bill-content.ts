import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { getCurrentCongress } from "@/lib/momentum";

/**
 * Which bills Congress has changed since we last read their title, summary and
 * text. backfill-bill-text re-reads them.
 *
 * Ingest used to fetch those once and stop: a bill with a sponsor and a
 * summary never had its titles or summary re-read, and a bill with any text
 * never got a later version of it. Congress rewrites bills whole, so the page
 * could end up describing a different bill: H.R. 185 reached the President on
 * Dec 4 2026 as the Epstein Files Transparency Act II, and Govroll still titled
 * and summarized it as the Responsible Legislating Act it was introduced as.
 *
 * Only bills past introduction count. They're where a rewrite happens and what
 * people read; the other ~17,500 of a Congress's ~19,800 bills almost never
 * change, and re-reading each on every new cosponsor would swamp the job.
 */

/** Congress.gov posts an action's pieces over the next day or two (the vote
 *  first, then the new title, then the engrossed text), so reading a bill once
 *  right after it acts isn't enough. A bill is read again daily until this long
 *  after its latest action. */
export const RECHECK_WINDOW_HOURS = 48;
export const RECHECK_EVERY_HOURS = 24;

/** How soon to retry a bill whose read failed. Congress.gov times out often
 *  enough that waiting a day each time would leave some bills stale for days;
 *  retrying every run would let a bill it can't serve hold up the rest. */
export const RETRY_EVERY_HOURS = 6;

/** Bills of an ended Congress count only this long after their latest action,
 *  so one signed in January is still picked up without re-reading the archive. */
export const ENDED_CONGRESS_DAYS = 90;

/** The share of a backfill-bill-text batch that changed bills may take. The
 *  rest stays for bills that have no text at all. */
export const CHANGED_BILL_SHARE = 0.6;

const MS_PER_HOUR = 3_600_000;

/**
 * Up to `limit` bills due for a re-read, latest action first, so a bill that
 * just passed goes ahead of one that only gained a cosponsor.
 *
 * A bill changed when Congress.gov says so (`congressUpdatedAt`, null until
 * fetch-bills next sees it in the feed) or at its latest action, whichever is
 * later. `textFetchAttemptedAt` is our last try at reading it and
 * `contentReadAt` the last one that got everything.
 */
export async function findChangedBills(
  db: Pick<PrismaClient, "$queryRaw">,
  limit: number,
  now: Date = new Date(),
): Promise<Array<{ id: number; billId: string }>> {
  if (limit <= 0) return [];
  const hoursAgo = (hours: number) =>
    new Date(now.getTime() - hours * MS_PER_HOUR);
  const triedAt = Prisma.sql`b."textFetchAttemptedAt"`;
  const readAt = Prisma.sql`b."contentReadAt"`;
  // Postgres's GREATEST ignores NULLs.
  const changedAt = Prisma.sql`GREATEST(b."congressUpdatedAt", b."latestActionDate")`;
  return db.$queryRaw<Array<{ id: number; billId: string }>>`
    SELECT b.id, b."billId"
    FROM "Bill" b
    WHERE b."currentStatus" <> 'introduced'
      AND (
        b."congressNumber" >= ${getCurrentCongress(now)}
        OR b."latestActionDate" >= ${hoursAgo(ENDED_CONGRESS_DAYS * 24)}
      )
      AND (
        -- not tried since it changed
        ${triedAt} IS NULL
        OR ${triedAt} < ${changedAt}
        -- tried, but the read failed
        OR (
          (${readAt} IS NULL OR ${readAt} < ${changedAt})
          AND ${triedAt} < ${hoursAgo(RETRY_EVERY_HOURS)}
        )
        -- read, but Congress.gov may still be posting the change
        OR (
          ${readAt} < b."latestActionDate"
            + make_interval(hours => ${RECHECK_WINDOW_HOURS}::int)
          AND ${triedAt} < ${hoursAgo(RECHECK_EVERY_HOURS)}
        )
      )
    ORDER BY b."latestActionDate" DESC NULLS LAST, ${triedAt} ASC NULLS FIRST, b.id
    LIMIT ${limit}
  `;
}
