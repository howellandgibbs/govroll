import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  findRollCallResult,
  readRollCallResults,
} from "@/lib/roll-call-result";
import { PASSAGE_CATEGORIES, settlesBill } from "@/lib/votes";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ billId: string }> },
) {
  const { billId } = await params;
  const id = parseInt(billId);

  try {
    const [publicVotes, actions, latestVersion] = await Promise.all([
      prisma.vote.groupBy({
        by: ["voteType"],
        where: { billId: id },
        _count: { voteType: true },
      }),
      prisma.billAction.findMany({
        where: { billId: id },
        select: { actionDate: true, text: true },
      }),
      prisma.billTextVersion.findFirst({
        where: { billId: id },
        orderBy: { versionDate: "desc" },
        select: {
          id: true,
          versionCode: true,
          versionType: true,
          versionDate: true,
        },
      }),
    ]);

    // The members' votes say who voted how. What came of it, and the count, are
    // in the bill's action log.
    const officialResults = readRollCallResults(actions);

    // Only the votes that can have settled the bill. A big one has dozens of
    // others, and any of those would read as its result.
    const congressionalVotes = await prisma.representativeVote.findMany({
      where: {
        billId: id,
        OR: [
          { category: { in: [...PASSAGE_CATEGORIES] } },
          ...officialResults
            .filter((r) => r.motion && r.carried)
            .map((r) => ({
              chamber: r.chamber.toLowerCase(),
              rollCallNumber: r.number,
            })),
        ],
      },
      select: {
        vote: true,
        rollCallNumber: true,
        chamber: true,
        votedAt: true,
        category: true,
      },
    });

    // Group congressional votes by roll call
    const rollCallMap = new Map<
      string,
      {
        rollCallNumber: number | null;
        chamber: string | null;
        votedAt: Date | null;
        category: string | null;
        votes: Record<string, number>;
      }
    >();

    for (const cv of congressionalVotes) {
      // The numbers start again every year, and a bill can last two.
      const key = `${cv.chamber}-${cv.rollCallNumber}-${cv.votedAt?.getUTCFullYear()}`;
      if (!rollCallMap.has(key)) {
        rollCallMap.set(key, {
          rollCallNumber: cv.rollCallNumber,
          chamber: cv.chamber,
          votedAt: cv.votedAt,
          // Every rep vote in one roll call shares its category; the card
          // needs it to pick the right pass/fail threshold.
          category: cv.category,
          votes: {},
        });
      }
      const group = rollCallMap.get(key)!;
      group.votes[cv.vote] = (group.votes[cv.vote] || 0) + 1;
    }

    // Sort roll calls by date (most recent first)
    const rollCalls = Array.from(rollCallMap.values())
      .sort((a, b) => {
        if (!a.votedAt || !b.votedAt) return 0;
        return b.votedAt.getTime() - a.votedAt.getTime();
      })
      .map((rc) => ({
        rollCallNumber: rc.rollCallNumber,
        chamber: rc.chamber,
        votedAt: rc.votedAt?.toISOString() || null,
        category: rc.category,
        votes: Object.entries(rc.votes).map(([vote, count]) => ({
          vote,
          count,
        })),
        result: findRollCallResult(officialResults, rc),
      }))
      // Another year's vote can have the number of the one that set it aside.
      .filter(settlesBill);

    // Also provide the flat aggregation for backward compat
    const allCongressionalVotes: Record<string, number> = {};
    for (const cv of congressionalVotes) {
      allCongressionalVotes[cv.vote] =
        (allCongressionalVotes[cv.vote] || 0) + 1;
    }

    return NextResponse.json({
      publicVotes: publicVotes.map((v) => ({
        voteType: v.voteType,
        count: v._count.voteType,
      })),
      congressionalVotes: Object.entries(allCongressionalVotes).map(
        ([vote, count]) => ({
          vote,
          count,
        }),
      ),
      rollCalls,
      latestVersion: latestVersion
        ? {
            id: latestVersion.id,
            versionCode: latestVersion.versionCode,
            versionType: latestVersion.versionType,
            versionDate: latestVersion.versionDate,
          }
        : null,
    });
  } catch (error) {
    console.error("Error fetching votes:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
