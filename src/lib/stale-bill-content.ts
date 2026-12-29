import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { daysSinceCongressEnded, getCurrentCongress } from "@/lib/momentum";

/**
 * Which bills Congress has changed since we last read their title, summary and
 * text, and which hold a text we know to be wrong. backfill-bill-text re-reads
 * them.
 *
 * Ingest used to fetch those once and stop: a bill with a sponsor and a
 * summary never had its titles or summary re-read, and a bill with any text
 * never got a later version of it. Congress rewrites bills whole, so the page
 * could end up describing a different bill: H.R. 185 reached the President on
 * Dec 4 2026 as the Epstein Files Transparency Act II, and Govroll still titled
 * and summarized it as the Responsible Legislating Act it was introduced as.
 *
 * Only bills past introduction count, those a committee has reported included.
 * They're where a rewrite happens and what people read; the other ~17,500 of a
 * Congress's ~19,800 bills almost never change, and re-reading each on every
 * new cosponsor would swamp the job.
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

/** How long the bills of a Congress that has ended are still followed at the
 *  normal pace. Those passed in its last days are signed, numbered and printed
 *  well into January, and those introduced then get their text a week or two
 *  later. After this their text is either here or never coming. */
export const ENDED_CONGRESS_DAYS = 90;

/** The current Congress, or the one before it for ENDED_CONGRESS_DAYS after
 *  that one ends. Bills from earlier ones aren't followed. */
export function oldestFollowedCongress(now: Date = new Date()): number {
  const current = getCurrentCongress(now);
  const days = daysSinceCongressEnded(current - 1, now);
  return days !== null && days < ENDED_CONGRESS_DAYS ? current - 1 : current;
}

/** Every Congress we follow, newest first. */
export function followedCongresses(now: Date = new Date()): number[] {
  const current = getCurrentCongress(now);
  return oldestFollowedCongress(now) < current
    ? [current, current - 1]
    : [current];
}

/** Texts stored before this came from a parser that dropped the words a bill
 *  puts into existing law: S. 254's ended at "is amended to read as follows:".
 *  The next read of a bill checks those it has against Congress.gov's, then
 *  moves their BillTextVersion.createdAt up so they aren't checked again. */
export const PARSER_REPAIRED_AT = new Date("2026-04-18T00:00:00Z");

/** Names the rules for what a read of a bill brings back. The IngestCursor row
 *  of this name holds when they went live, and two kinds of bill last read
 *  before that are read once more:
 *
 *  - A law may show the summary of an earlier version of it. We took the one
 *    edited last, and until Dec 11 2026 nothing told us when the law's own came
 *    out, months after the signing.
 *  - A text copied from GovInfo still has a code for a name, and for a date the
 *    day we copied it: H.R. 4016's read "pcs, Apr 20, 2026". */
const READING_RULES = "reading-rules-2026-12";

/** The share of a backfill-bill-text batch that changed bills may take. The
 *  rest stays for bills that have no text at all. */
export const CHANGED_BILL_SHARE = 0.6;

/** After this many bills in order of urgency comes the one that has waited
 *  longest since we last tried it. In December 2026 new actions alone filled
 *  every batch, and nothing that last acted before mid-July got read. */
const URGENT_PER_WAITING = 4;

const MS_PER_HOUR = 3_600_000;

/** Notes when READING_RULES went live, the first time it's called. */
export async function startReadingRules(
  db: Pick<PrismaClient, "ingestCursor">,
  now: Date = new Date(),
): Promise<void> {
  await db.ingestCursor.upsert({
    where: { key: READING_RULES },
    create: { key: READING_RULES, cursor: now },
    update: {},
  });
}

/**
 * Marks as checked the old parser's texts that can't lack anything, about seven
 * in ten of them, so only the others cost a read. Every text that said "the
 * following" was emptied and read again when the parser was repaired, and a
 * page stored as it came was never parsed.
 */
export async function markWholeTexts(
  db: Pick<PrismaClient, "$executeRaw">,
  now: Date = new Date(),
): Promise<void> {
  await db.$executeRaw`
    UPDATE "BillTextVersion" SET "createdAt" = ${now}
    WHERE "createdAt" < ${PARSER_REPAIRED_AT}
      AND ("fullText" LIKE '<%' OR "fullText" ILIKE '%the following%')
  `;
}

/**
 * Up to `limit` bills due for a re-read, most urgent first:
 *
 * 1. laws whose signed text we don't have
 * 2. bills that passed or failed a vote after our newest text of them
 * 3. bills that have acted since we last tried them
 * 4. other laws
 * 5. other bills that have been voted on, with a text from the old parser
 * 6. the rest
 *
 * Within each, the latest action goes first.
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
  const votedOn = Prisma.sql`b."currentStatus" NOT IN ('introduced', 'reported')`;
  const isLaw = Prisma.sql`b."currentStatus" LIKE 'enacted%'`;
  // The enrolled bill is the text the President signs.
  const lacksSignedText = Prisma.sql`(${isLaw} AND NOT held.enrolled)`;
  return db.$queryRaw<Array<{ id: number; billId: string }>>`
    WITH due AS (
      SELECT b.id, b."billId", b."latestActionDate", ${triedAt} AS "triedAt",
        CASE
          WHEN ${lacksSignedText} THEN 1
          WHEN ${votedOn} AND NOT ${isLaw}
            AND (held.newest >= b."currentStatusDate") IS NOT TRUE THEN 2
          WHEN ${triedAt} < b."latestActionDate" THEN 3
          WHEN ${isLaw} THEN 4
          WHEN ${votedOn} AND held."fromOldParser" THEN 5
          ELSE 6
        END AS priority
      FROM "Bill" b
      CROSS JOIN LATERAL (
        SELECT
          MAX(v."versionDate") AS newest,
          COALESCE(BOOL_OR(v."versionCode" = 'enr'), false) AS enrolled,
          COALESCE(BOOL_OR(v."createdAt" < ${PARSER_REPAIRED_AT}), false)
            AS "fromOldParser",
          COALESCE(BOOL_OR(v."versionType" = v."versionCode"), false)
            AS unnamed
        FROM "BillTextVersion" v
        WHERE v."billId" = b.id AND v."fullText" IS NOT NULL
      ) held
      WHERE b."congressNumber" >= ${oldestFollowedCongress(now)}
        AND (
          b."currentStatus" <> 'introduced'
          -- a committee's report puts a bill on the calendar, not in its status
          OR EXISTS (
            SELECT 1 FROM "BillAction" a
            WHERE a."billId" = b.id AND a."actionType" = 'Calendars'
          )
          -- a text cut short is wrong wherever the bill stands
          OR held."fromOldParser"
        )
        AND (
          -- not tried since it changed
          ${triedAt} IS NULL
          OR ${triedAt} < ${changedAt}
          -- tried, but we still lack something
          OR (
            (
              ${readAt} IS NULL
              OR ${readAt} < ${changedAt}
              OR ${lacksSignedText}
              OR held."fromOldParser"
              OR (
                (${isLaw} OR held.unnamed)
                AND ${readAt} < (
                  SELECT cursor FROM "IngestCursor"
                  WHERE key = ${READING_RULES}
                )
              )
            )
            AND ${triedAt} < ${hoursAgo(RETRY_EVERY_HOURS)}
          )
          -- read, but Congress.gov may still be posting the change
          OR (
            ${readAt} < GREATEST(
              b."latestActionDate"
                + make_interval(hours => ${RECHECK_WINDOW_HOURS}::int),
              -- a day without a time, which may not have been over
              b."congressUpdatedAt" + INTERVAL '1 day'
            )
            AND ${triedAt} < ${hoursAgo(RECHECK_EVERY_HOURS)}
          )
        )
    ), placed AS (
      SELECT id, "billId",
        ROW_NUMBER() OVER (
          ORDER BY priority, "latestActionDate" DESC NULLS LAST,
            "triedAt" ASC NULLS FIRST, id
        ) AS urgency,
        ROW_NUMBER() OVER (ORDER BY "triedAt" ASC NULLS LAST, id) AS waiting
      FROM due
    )
    SELECT id, "billId" FROM placed
    ORDER BY LEAST(urgency, waiting * ${URGENT_PER_WAITING}), urgency
    LIMIT ${limit}
  `;
}
