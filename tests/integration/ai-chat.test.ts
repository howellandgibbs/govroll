import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { buildBillChatSystemPrompt, streamBillChatResponse } from "@/lib/ai";
import { POST } from "@/app/api/ai/chat/route";
import { getTestPrisma } from "./db";
import { seedBill, seedRepresentative } from "./fixtures";

vi.mock("@/lib/auth", () => ({
  getAuthenticatedUserId: async () => ({ userId: "visitor", error: null }),
}));
vi.mock("@/lib/ai-intent-classifier", () => ({
  classifyChatIntent: async () => ({
    classification: { intent: "direct", namedBill: null, reasoning: "" },
    fallback: true,
    usage: { model: "none", inputTokens: 0, outputTokens: 0 },
  }),
}));
// Everything but the call to the model.
vi.mock("@/lib/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai")>()),
  streamBillChatResponse: vi.fn(async () => ({
    consumeStream: async () => {},
    toUIMessageStreamResponse: () => new Response(),
  })),
}));

/** What the model is told when a visitor asks about a bill. */
async function promptFor(billId: number, mentionedRepBioguideId?: string) {
  const res = await POST(
    new NextRequest("http://localhost/api/ai/chat", {
      method: "POST",
      body: JSON.stringify({
        billId,
        mentionedRepBioguideId,
        messages: [
          {
            id: "1",
            role: "user",
            parts: [{ type: "text", text: "Why did they vote that way?" }],
          },
        ],
      }),
    }),
  );
  expect(res.status).toBe(200);
  const { billTitle, billSections, metadata, repVoteContext } = vi.mocked(
    streamBillChatResponse,
  ).mock.lastCall![0];
  return buildBillChatSystemPrompt(billTitle, billSections, metadata, {
    repVoteContext,
  });
}

beforeEach(async () => {
  // A day the 119th Congress was sitting. These are its bills, and what the AI is
  // told about them changes once it ends. The database needs real timers, so only
  // the date is fixed.
  vi.useFakeTimers({
    now: new Date("2026-12-29T18:00:00Z"),
    toFake: ["Date"],
  });
  await getTestPrisma().profile.create({ data: { id: "visitor" } });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("what the AI is told about a bill", () => {
  it("doesn't pass off a yes to tabling a resolution as a yes to it", async () => {
    // H.Res. 939, while its stored status waits for the job to catch up.
    const { id } = await seedBill({
      billType: "house_simple_resolution",
      currentStatus: "introduced",
    });
    await getTestPrisma().billAction.createMany({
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
    const member = await seedRepresentative({
      firstName: "Jane",
      lastName: "Doe",
      state: "OH",
      district: "3",
      chamber: "representative",
    });
    await getTestPrisma().representativeVote.create({
      data: {
        billId: id,
        representativeId: member.id,
        vote: "Yea",
        rollCallNumber: 322,
        chamber: "house",
        votedAt: new Date("2025-12-11T14:02:00Z"),
        category: "impeachment",
      },
    });

    const prompt = await promptFor(id, member.bioguideId);
    expect(prompt).toContain(
      "Rep. Jane Doe (D-OH-3) voted Yes to set it aside (table), not on the bill itself, in the House on 2025-12-11 (roll call #322).",
    );
    expect(prompt).toContain("Current status: Tabled in the House.");
  });

  it("sends a constitutional amendment to the states, not the President", async () => {
    // H.J.Res. 222 of the 119th.
    const { id } = await seedBill({
      billType: "house_joint_resolution",
      title:
        "Proposing an amendment to the Constitution of the United States to prohibit any person who has citizenship of a country other than the United States from serving as a Representative or Senator in Congress.",
      currentStatus: "introduced",
    });

    const prompt = await promptFor(id);
    expect(prompt).toContain(
      "Current status: Introduced in the House. This proposed constitutional amendment has been filed",
    );
    expect(prompt).toContain(
      "then ratification by 38 of the 50 states, to become part of the Constitution. It doesn't go to the President.",
    );
    expect(prompt).not.toContain("signed by the President");
  });

  it("gives cosponsors the right titles, and only the newest actions", async () => {
    const { id } = await seedBill({ billType: "senate_bill" });
    for (const [lastName, chamber] of [
      ["Senator", "senator"],
      ["Left", "former_senator"],
      ["Member", "representative"],
    ]) {
      const { id: representativeId } = await seedRepresentative({
        lastName,
        chamber,
      });
      await getTestPrisma().billCosponsor.create({
        data: { billId: id, representativeId },
      });
    }
    await getTestPrisma().billAction.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({
        billId: id,
        actionDate: new Date(Date.UTC(2026, 0, i + 1)),
        text: `Action ${i + 1}.`,
      })),
    });

    const prompt = await promptFor(id);
    expect(prompt).toMatch(/Sen\. Test Senator \(D-CA/);
    expect(prompt).toMatch(/Former Sen\. Test Left \(D-CA/);
    expect(prompt).toMatch(/Rep\. Test Member \(D-CA-1\)/);
    expect(prompt).not.toContain("Action 5.");
    expect(prompt).toMatch(/Action 6\.[^]*Action 20\./);
  });
});
