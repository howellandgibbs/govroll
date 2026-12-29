import type { PrismaClient } from "@/generated/prisma/client";

/** When we stored our first text. One dated earlier has its real date. */
const FIRST_STORED = new Date("2026-04-01T00:00:00Z");

/**
 * Gives the texts that came without a date the one they should have.
 *
 * Congress.gov dates every version of a bill but the enrolled one, and a copy
 * from GovInfo has neither date nor name. Both are stored under the day we
 * fetched them, which put "Enrolled Bill · Apr 17, 2026" on a law signed in July
 * 2025, and "ih · Apr 20, 2026" on bills introduced that January.
 *
 * backfill-bill-text runs this after each batch, because the day an enrolled
 * bill reaches the President is often not known yet when its text appears.
 */
export async function dateUndatedTexts(
  db: Pick<PrismaClient, "$executeRaw">,
): Promise<void> {
  // An enrolled bill is final once it's presented to the President. One that
  // isn't yet, or never is (a concurrent resolution), goes by its latest action.
  // Noon UTC is that day all over the US, and sorts after another version of
  // the same day, which Congress.gov puts at midnight Eastern.
  await db.$executeRaw`
    UPDATE "BillTextVersion" v
    SET "versionDate" = enrolled.day
    FROM (
      SELECT t.id,
        COALESCE(
          (
            SELECT MAX(a."actionDate") FROM "BillAction" a
            WHERE a."billId" = b.id AND a.text LIKE 'Presented to President%'
          ),
          b."latestActionDate"
        ) + interval '12 hours' AS day
      FROM "BillTextVersion" t
      JOIN "Bill" b ON b.id = t."billId"
      WHERE t."versionCode" = 'enr' AND t."versionDate" >= ${FIRST_STORED}
    ) enrolled
    WHERE v.id = enrolled.id AND v."versionDate" <> enrolled.day
  `;

  // Congress.gov dates the introduced text the day the bill was introduced.
  // GovInfo's copies of later versions wait for fetchBillTextFunction to read
  // the bill again and find them in Congress.gov's own list.
  await db.$executeRaw`
    UPDATE "BillTextVersion" v
    SET "versionType" = CASE v."versionCode"
        WHEN 'ih' THEN 'Introduced in House'
        ELSE 'Introduced in Senate'
      END,
      "versionDate" =
        b."introducedDate" AT TIME ZONE 'America/New_York' AT TIME ZONE 'UTC'
    FROM "Bill" b
    WHERE b.id = v."billId"
      AND v."versionCode" IN ('ih', 'is')
      AND v."versionType" = v."versionCode"
      AND v."versionDate" >= ${FIRST_STORED}
  `;
}
