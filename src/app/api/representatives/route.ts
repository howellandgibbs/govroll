import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getRepresentativesByAddress } from "@/lib/civic-api";
import { summarizeChamberPassage } from "@/lib/passage-summary";
import { vacantSeats } from "@/lib/representative-utils";
import {
  assertIpRateLimit,
  getClientIp,
  RateLimitError,
} from "@/lib/rate-limit";
import {
  findRollCallResult,
  readRollCallResults,
} from "@/lib/roll-call-result";
import { isPassageCategory } from "@/lib/votes";

/** Per-IP ceiling on address lookups per hour. Matches the by-address route —
 *  each distinct address is a fresh billed geocode (repeats hit the in-process
 *  cache), so this bounds a single source looping addresses. */
const MAX_REP_LOOKUPS_PER_IP_PER_HOUR = 60;

export async function POST(request: NextRequest) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 },
    );
  }
  const { address, billId } = body;

  if (!address || !billId) {
    return NextResponse.json(
      { error: "Address and billId are required" },
      { status: 400 },
    );
  }

  try {
    assertIpRateLimit(getClientIp(request), MAX_REP_LOOKUPS_PER_IP_PER_HOUR);
  } catch (err) {
    if (err instanceof RateLimitError) {
      return NextResponse.json(err.toJSON(), {
        status: 429,
        headers: { "Retry-After": String(err.retryAfterSeconds) },
      });
    }
    throw err;
  }

  try {
    const data = await getRepresentativesByAddress(address);
    if (!data) {
      return NextResponse.json(
        {
          error:
            "Could not geocode address. Please check the address and try again.",
        },
        { status: 400 },
      );
    }
    const { officials } = data;

    const bill = await prisma.bill.findUnique({
      where: { id: parseInt(billId) },
      // Skip fullText and other large columns so this endpoint
      // doesn't ship megabytes per request.
      select: {
        id: true,
        billType: true,
        title: true,
        currentStatus: true,
        congressNumber: true,
        latestActionDate: true,
        sponsorBioguideId: true,
        introducedDate: true,
        actions: {
          select: {
            actionDate: true,
            chamber: true,
            text: true,
            actionType: true,
          },
        },
      },
    });

    if (!bill) {
      return NextResponse.json({ error: "Bill not found" }, { status: 404 });
    }

    // Count roll calls per chamber for this bill, split into passage
    // votes vs procedural votes. Only passage votes prove the chamber
    // recorded individual names on final disposition — a motion to
    // suspend or recommit gets a recorded vote even when the bill
    // itself passes by voice afterward.
    const rollCalls = await prisma.representativeVote.groupBy({
      by: ["chamber", "category", "rollCallNumber"],
      where: { billId: bill.id },
    });
    const rollCallCounts = {
      house: { passage: 0, procedural: 0 },
      senate: { passage: 0, procedural: 0 },
    };
    for (const { chamber, category } of rollCalls) {
      if (chamber !== "house" && chamber !== "senate") continue;
      const bucket = isPassageCategory(category) ? "passage" : "procedural";
      rollCallCounts[chamber][bucket]++;
    }

    const chamberPassage = summarizeChamberPassage(
      bill,
      bill.actions,
      rollCallCounts,
    );
    const relevantSeats = chamberPassage.map((c) =>
      c.chamber === "house" ? "representative" : "senator",
    );

    // `officials` are already full Representative rows loaded in
    // getRepresentativesByAddress — re-fetching them here would be a
    // redundant round trip per rep. Fan out the vote + cosponsor lookups
    // as two batched findMany calls instead of 2N per-rep queries, which
    // is what pushed this route past the 60s Hobby cap.
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const repIds: number[] = officials
      .map((o: any) => o.id)
      .filter((id: unknown): id is number => typeof id === "number" && id > 0);

    const [allVotesForBill, cosponsorRows] =
      repIds.length > 0
        ? await Promise.all([
            prisma.representativeVote.findMany({
              where: {
                billId: bill.id,
                representativeId: { in: repIds },
              },
              orderBy: { votedAt: "desc" },
              select: {
                representativeId: true,
                vote: true,
                rollCallNumber: true,
                chamber: true,
                votedAt: true,
                category: true,
              },
            }),
            prisma.billCosponsor.findMany({
              where: {
                billId: bill.id,
                representativeId: { in: repIds },
              },
              select: {
                representativeId: true,
                sponsoredAt: true,
                isOriginal: true,
                withdrawnAt: true,
              },
            }),
          ])
        : [[], []];

    type VoteRow = (typeof allVotesForBill)[number];
    const votesByRep = new Map<number, VoteRow[]>();
    for (const v of allVotesForBill) {
      const bucket = votesByRep.get(v.representativeId);
      if (bucket) bucket.push(v);
      else votesByRep.set(v.representativeId, [v]);
    }
    const cosponsorByRep = new Map(
      cosponsorRows.map((c) => [c.representativeId, c] as const),
    );

    // The category files a motion to table or refer as a procedural vote. The
    // action log says which it was.
    const officialResults = readRollCallResults(bill.actions);
    const motionOf = (v: VoteRow) =>
      findRollCallResult(officialResults, v)?.motion ?? null;

    const repsWithVotes = officials.map((official: any) => {
      const allVotes = votesByRep.get(official.id) ?? [];
      const cosponsorRow = cosponsorByRep.get(official.id) ?? null;

      // The latest vote on passage. Without one, the latest of any kind, which
      // the panel labels with what it was on.
      const latestVote =
        allVotes.find((v) => isPassageCategory(v.category)) ?? allVotes[0];

      return {
        bioguideId: official.bioguideId,
        slug: official.slug,
        firstName: official.firstName,
        lastName: official.lastName,
        state: official.state,
        district: official.district,
        party: official.party,
        chamber: official.chamber,
        imageUrl: official.imageUrl,
        link: official.link,
        phone: official.phone ?? null,
        id: official.id,
        name: official.name,
        vote: latestVote?.vote || "No vote recorded",
        voteCategory: latestVote?.category || null,
        voteMotion: latestVote ? motionOf(latestVote) : null,
        voteChamber: latestVote?.chamber ?? null,
        voteDate: latestVote?.votedAt?.toISOString() || null,
        voteHistory:
          allVotes.length > 1
            ? allVotes.map((v) => ({
                vote: v.vote,
                rollCallNumber: v.rollCallNumber,
                chamber: v.chamber,
                votedAt: v.votedAt?.toISOString() || null,
                category: v.category,
                motion: motionOf(v),
              }))
            : null,
        cosponsorship: cosponsorRow
          ? {
              sponsoredAt: cosponsorRow.sponsoredAt?.toISOString() || null,
              isOriginal: cosponsorRow.isOriginal,
              withdrawnAt: cosponsorRow.withdrawnAt?.toISOString() || null,
            }
          : null,
      };
    });
    /* eslint-enable @typescript-eslint/no-explicit-any */

    const filteredReps = repsWithVotes.filter((rep) =>
      relevantSeats.includes(rep.chamber),
    );
    const vacancies = vacantSeats(data.state, data.district, officials).filter(
      (seat) => relevantSeats.includes(seat.chamber),
    );

    return NextResponse.json({
      representatives: filteredReps,
      vacancies,
      chamberPassage,
      sponsorBioguideId: bill.sponsorBioguideId,
      introducedDate: bill.introducedDate?.toISOString() ?? null,
    });
  } catch (error) {
    console.error("Error fetching representatives:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
