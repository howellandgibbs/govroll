import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getRepresentativesByAddress } from "@/lib/civic-api";
import { POST } from "@/app/api/representatives/route";
import { getTestPrisma } from "./db";
import { seedBill, seedRepresentative } from "./fixtures";

vi.mock("@/lib/civic-api", () => ({ getRepresentativesByAddress: vi.fn() }));

type Member = Awaited<ReturnType<typeof seedRepresentative>>;

async function membersOn(billId: number, officials: Member[]) {
  vi.mocked(getRepresentativesByAddress).mockResolvedValue({
    officials,
    state: "CA",
    district: "34",
  } as unknown as Awaited<ReturnType<typeof getRepresentativesByAddress>>);
  const res = await POST(
    new NextRequest("http://localhost/api/representatives", {
      method: "POST",
      body: JSON.stringify({ address: "1 Main St", billId }),
    }),
  );
  expect(res.status).toBe(200);
  return res.json();
}

const db = getTestPrisma;
let house: Member;
let senator: Member;

beforeEach(async () => {
  house = await seedRepresentative({ chamber: "representative" });
  senator = await seedRepresentative({ chamber: "senator" });
});

describe("POST /api/representatives", () => {
  it("says what a vote was on when it wasn't on passage", async () => {
    // H.Res. 939
    const { id } = await seedBill({ billType: "house_simple_resolution" });
    await db().billAction.createMany({
      data: [
        {
          billId: id,
          actionDate: new Date("2025-12-10"),
          text: "Submitted in House",
          actionType: "IntroReferral",
        },
        {
          billId: id,
          actionDate: new Date("2025-12-11"),
          chamber: "House",
          text: "On motion to table the measure Agreed to by the Yeas and Nays: 237 - 140, 47 Present (Roll no. 322).",
          actionType: "Floor",
        },
      ],
    });
    const colleague = await seedRepresentative({ chamber: "representative" });
    const newcomer = await seedRepresentative({ chamber: "representative" });
    await db().representativeVote.createMany({
      data: [house, colleague].map((member, i) => ({
        billId: id,
        representativeId: member.id,
        vote: i ? "Present" : "Yea",
        rollCallNumber: 322,
        chamber: "house",
        votedAt: new Date("2025-12-11T14:02:00Z"),
        category: "impeachment",
      })),
    });

    const { representatives, chamberPassage } = await membersOn(id, [
      house,
      colleague,
      newcomer,
      senator,
    ]);
    const tabling = { voteCategory: "impeachment", voteMotion: "table" };
    expect(representatives).toMatchObject([
      { bioguideId: house.bioguideId, vote: "Yea", ...tabling },
      { bioguideId: colleague.bioguideId, vote: "Present", ...tabling },
      {
        bioguideId: newcomer.bioguideId,
        vote: "No vote recorded",
        voteMotion: null,
      },
    ]);
    expect(chamberPassage).toEqual([
      expect.objectContaining({
        chamber: "house",
        status: "rejected",
        rejectionReason: "tabled",
        how: "recorded",
        count: { yeas: 237, nays: 140 },
        // One vote, however many members' rows we hold of it.
        proceduralRollCallCount: 1,
      }),
    ]);
  });

  it("takes a member's position from the vote on passage", async () => {
    // An attempt to override a veto, then a vote on what to do with the veto
    // message. The member has since moved to the Senate.
    const { id } = await seedBill({
      billType: "house_bill",
      currentStatus: "prov_kill_veto",
    });
    await db().representativeVote.createMany({
      data: [
        {
          vote: "Nay",
          rollCallNumber: 8,
          votedAt: new Date("2026-01-08T17:20:00Z"),
          category: "veto_override",
        },
        {
          vote: "Yea",
          rollCallNumber: 9,
          votedAt: new Date("2026-01-08T17:31:00Z"),
          category: "procedural",
        },
      ].map((vote) => ({
        ...vote,
        billId: id,
        representativeId: senator.id,
        chamber: "house",
      })),
    });

    const { representatives } = await membersOn(id, [senator]);
    expect(representatives).toMatchObject([
      {
        vote: "Nay",
        voteCategory: "veto_override",
        voteChamber: "house",
        voteDate: "2026-01-08T17:20:00.000Z",
        voteHistory: [
          { category: "procedural" },
          { category: "veto_override" },
        ],
      },
    ]);
  });

  it("names the seats nobody holds, in the chambers the measure is for", async () => {
    const both = await seedBill({
      billType: "house_bill",
      currentStatus: "pass_over_house",
    });
    const houseOnly = await seedBill({ billType: "house_simple_resolution" });
    const seat = (chamber: string, district: string | null) => ({
      chamber,
      state: "CA",
      district,
    });
    expect((await membersOn(both.id, [senator])).vacancies).toEqual([
      seat("senator", null),
      seat("representative", "34"),
    ]);
    expect((await membersOn(houseOnly.id, [senator])).vacancies).toEqual([
      seat("representative", "34"),
    ]);
    expect((await membersOn(houseOnly.id, [house])).vacancies).toEqual([]);
  });
});
