import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/votes/[billId]/route";
import { getTestPrisma } from "./db";
import { seedBill, seedRepresentative } from "./fixtures";

async function votesOn(billId: number) {
  const res = await GET(new Request("http://localhost/"), {
    params: Promise.resolve({ billId: String(billId) }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

/** One member's vote on a bill, which is all it takes to hold a roll call. */
async function seedVote(
  billId: number,
  vote: {
    vote: string;
    rollCallNumber: number;
    chamber: string;
    votedAt: Date;
    category: string;
  },
) {
  const { id } = await seedRepresentative();
  await getTestPrisma().representativeVote.create({
    data: { billId, representativeId: id, ...vote },
  });
}

function seedAction(billId: number, day: string, text: string) {
  return getTestPrisma().billAction.create({
    data: { billId, actionDate: new Date(day), text, actionType: "Floor" },
  });
}

describe("GET /api/votes/[billId]", () => {
  it("gives the clerk's count and result beside our own rows", async () => {
    // H.R. 4, which the site called tied at 211.
    const { id } = await seedBill({ billType: "house_bill" });
    await seedAction(
      id,
      "2025-06-12",
      "On passage Passed by the Yeas and Nays: 214 - 212 (Roll no. 168). (text: CR H2796)",
    );
    const roll168 = {
      rollCallNumber: 168,
      chamber: "house",
      votedAt: new Date("2025-06-12T16:11:00Z"),
      category: "passage",
    };
    await seedVote(id, { ...roll168, vote: "Yea" });
    await seedVote(id, { ...roll168, vote: "Nay" });
    // The Senate's, whose result we haven't read yet.
    await seedVote(id, {
      vote: "Yea",
      rollCallNumber: 411,
      chamber: "senate",
      votedAt: new Date("2025-07-17"),
      category: "passage",
    });

    const { rollCalls } = await votesOn(id);
    expect(rollCalls).toEqual([
      {
        rollCallNumber: 411,
        chamber: "senate",
        votedAt: "2025-07-17T00:00:00.000Z",
        category: "passage",
        votes: [{ vote: "Yea", count: 1 }],
        result: null,
      },
      {
        rollCallNumber: 168,
        chamber: "house",
        votedAt: "2025-06-12T16:11:00.000Z",
        category: "passage",
        votes: expect.arrayContaining([
          { vote: "Yea", count: 1 },
          { vote: "Nay", count: 1 },
        ]),
        result: {
          chamber: "House",
          number: 168,
          date: "2025-06-12",
          yeas: 214,
          nays: 212,
          present: null,
          carried: true,
          motion: null,
        },
      },
    ]);
  });

  it("tells apart two years' votes with the same number", async () => {
    const { id } = await seedBill({ billType: "house_bill" });
    for (const [day, count] of [
      ["2025-05-22", "Passed by recorded vote: 215 - 214"],
      ["2026-05-14", "Passed by recorded vote: 218 - 210"],
    ]) {
      await seedAction(id, day, `On passage ${count} (Roll no. 145).`);
      await seedVote(id, {
        vote: "Yea",
        rollCallNumber: 145,
        chamber: "house",
        votedAt: new Date(`${day}T10:54:00Z`),
        category: "passage",
      });
    }

    const { rollCalls } = await votesOn(id);
    expect(
      rollCalls.map((rc: { result: { yeas: number } }) => rc.result.yeas),
    ).toEqual([218, 215]);
  });

  const onFloor = (rollCallNumber: number, votedAt: string) => ({
    vote: "Yea",
    rollCallNumber,
    chamber: "house",
    votedAt: new Date(votedAt),
    category: "procedural",
  });

  it("says when a vote set the resolution aside", async () => {
    // H.Res. 939
    const { id } = await seedBill({ billType: "house_simple_resolution" });
    await seedAction(
      id,
      "2025-12-11",
      "On motion to table the measure Agreed to by the Yeas and Nays: 237 - 140, 47 Present (Roll no. 322).",
    );
    await seedVote(id, {
      ...onFloor(322, "2025-12-11T14:02:00Z"),
      category: "impeachment",
    });
    // Made up: the next year's vote with the same number.
    await seedVote(id, onFloor(322, "2026-11-12T14:02:00Z"));

    const { rollCalls } = await votesOn(id);
    expect(rollCalls).toHaveLength(1);
    expect(rollCalls[0]).toMatchObject({
      rollCallNumber: 322,
      votedAt: "2025-12-11T14:02:00.000Z",
      result: {
        yeas: 237,
        nays: 140,
        present: 47,
        carried: true,
        motion: "table",
      },
    });
  });

  it("leaves out votes that settled nothing", async () => {
    // H.Res. 888: the House voted on sending it to committee and refused.
    const { id } = await seedBill({ billType: "house_simple_resolution" });
    await seedAction(
      id,
      "2025-11-18",
      "On motion to refer Failed by the Yeas and Nays: 213 - 214 (Roll no. 293).",
    );
    await seedVote(id, onFloor(293, "2025-11-18T21:30:00Z"));

    const body = await votesOn(id);
    expect(body.rollCalls).toEqual([]);
    expect(body.congressionalVotes).toEqual([]);
  });
});
