import { PrismaClient } from "@/generated/prisma/client";
import { voteCastAt } from "@/lib/vote-time";
import type { Chamber } from "./types";

/**
 * When a chamber last took a roll call, from the votes we store.
 *
 * This runs against our own DB, so it still answers when a floor page can't be
 * read, and it reflects actual voting rather than a published schedule. Votes
 * are stored by an hourly job, so the newest one is often half an hour old.
 *
 * Null when only the day of the newest vote is known (Voteview gives no time):
 * midnight in `votedAt`, see src/lib/vote-time.ts.
 *
 * Chamber filtering: `RepresentativeVote.chamber` is normalized to
 * lowercase ("house" / "senate") at write time (fetch-votes.ts), so we
 * match it exactly — letting the (chamber, "votedAt" DESC) index serve
 * this query instead of a full scan under ILIKE.
 */
export async function getLastVoteAt(
  prisma: PrismaClient,
  chamber: Chamber,
): Promise<Date | null> {
  const rows = await prisma.$queryRaw<{ votedAt: Date | null }[]>`
    SELECT "votedAt"
    FROM "RepresentativeVote"
    WHERE "chamber" = ${chamber}
      AND "votedAt" IS NOT NULL
    ORDER BY "votedAt" DESC
    LIMIT 1
  `;
  const votedAt = rows[0]?.votedAt;
  if (!votedAt || votedAt.toISOString().endsWith("T00:00:00.000Z")) return null;
  return voteCastAt(votedAt);
}
