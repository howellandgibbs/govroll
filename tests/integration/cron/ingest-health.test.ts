import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/cron/ingest-health/route";
import { getTestPrisma } from "../db";
import { seedBill, seedRepresentative } from "../fixtures";
import { invokeCron } from "../invoke";

// The 5-minute tick's heartbeat: without a fresh one, "the scheduler is down"
// is itself a breach.
async function seedFreshTick() {
  await getTestPrisma().cronJob.create({
    data: { name: "tick", lastStartedAt: new Date() },
  });
}

// Both cursor-based crons must look fresh, or their absence/staleness is itself
// a breach. Helper seeds them at `now()`, along with the tick's heartbeat.
async function seedFreshCursors() {
  const db = getTestPrisma();
  await seedFreshTick();
  await db.ingestCursor.create({
    data: { key: "fetch-bills", cursor: new Date() },
  });
  await db.ingestCursor.createMany({
    data: [
      { key: "fetch-votes-house", cursor: new Date() },
      { key: "fetch-votes-senate", cursor: new Date() },
    ],
  });
}

describe("GET /api/cron/ingest-health", () => {
  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("reports healthy when cursors are fresh and nothing is stalled", async () => {
    await seedFreshCursors();

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.healthy).toBe(true);
    expect(body.breaches).toEqual([]);
  });

  it("flags a missing cursor as never-run", async () => {
    await seedFreshTick();
    // fetch-votes-senate has no row at all.
    await getTestPrisma().ingestCursor.createMany({
      data: [
        { key: "fetch-bills", cursor: new Date() },
        { key: "fetch-votes-house", cursor: new Date() },
      ],
    });

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.healthy).toBe(false);
    expect(body.breaches).toHaveLength(1);
    expect(body.breaches[0].pipeline).toBe("fetch-votes-senate");
    expect(body.breaches[0].detail).toContain("never completed a run");
  });

  it("flags a cursor that hasn't advanced past its limit", async () => {
    await seedFreshCursors();
    // `updatedAt` is @updatedAt (auto-stamped to now() on write), so force it
    // into the past with raw SQL to simulate a stuck cron.
    await getTestPrisma().$executeRaw`
      UPDATE "IngestCursor" SET "updatedAt" = now() - interval '20 hours'
      WHERE key = 'fetch-bills'
    `;

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.healthy).toBe(false);
    expect(body.breaches).toHaveLength(1);
    expect(body.breaches[0].pipeline).toBe("fetch-bills");
    expect(body.breaches[0].detail).toContain("hasn't advanced");
  });

  it("flags refresh-metadata as silently stalled (backlog + stale stamp)", async () => {
    await seedFreshCursors();
    // A bill in the metadata gap (shortText null) whose last refresh is well
    // past the 24h limit — the #139 signature: work queued, nothing advancing.
    await getTestPrisma().bill.create({
      data: {
        billId: "house_bill-1-119",
        title: "Stalled Metadata Act",
        date: new Date("2026-01-01"),
        billType: "house_bill",
        currentStatus: "introduced",
        currentStatusDate: new Date("2026-01-01"),
        introducedDate: new Date("2026-01-01"),
        link: "https://www.congress.gov/bill/119th-congress/house-bill/1",
        shortText: null,
        lastMetadataRefreshAt: new Date(Date.now() - 30 * 3_600_000),
      },
    });

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.healthy).toBe(false);
    expect(body.breaches).toHaveLength(1);
    expect(body.breaches[0].pipeline).toBe("refresh-bill-metadata");
    expect(body.breaches[0].detail).toContain("not advancing");
  });

  describe("roll calls Congress.gov recorded", () => {
    // Congress.gov dates an action to the day; fetch-bills stores UTC midnight.
    // Three days back is always past the grace; one day back never is.
    function utcDaysAgo(days: number) {
      const d = new Date();
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCDate(d.getUTCDate() - days);
      return d;
    }
    const cloture = (n: number) =>
      `Cloture on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 53 - 46. Record Vote Number: ${n}.`;

    // Freshly stamped by refresh-metadata, so that check can't fire.
    function seedVotedBill(overrides: Parameters<typeof seedBill>[0]) {
      return seedBill({ lastMetadataRefreshAt: new Date(), ...overrides });
    }

    /** As after backfill-bill-actions read the bill. */
    function storeLatestAction(bill: Awaited<ReturnType<typeof seedBill>>) {
      return getTestPrisma().billAction.create({
        data: {
          billId: bill.id,
          actionDate: bill.latestActionDate!,
          chamber: "Senate",
          text: bill.latestActionText!,
        },
      });
    }

    async function storeRollCall(
      billId: number,
      chamber: "senate" | "house",
      rollCallNumber: number,
      votedAt: Date,
    ) {
      const member = await seedRepresentative({
        chamber: chamber === "senate" ? "senator" : "representative",
      });
      await getTestPrisma().representativeVote.create({
        data: {
          representativeId: member.id,
          billId,
          vote: "Nay",
          rollCallNumber,
          chamber,
          votedAt,
          category: "cloture",
        },
      });
    }

    it("flags one that fetch-votes never stored", async () => {
      await seedFreshCursors();
      const bill = await seedVotedBill({
        billId: "senate_bill-7008-119",
        billType: "senate_bill",
        latestActionText: cloture(253),
        latestActionDate: utcDaysAgo(3),
      });
      // The House's roll call 253 that day is a different vote.
      await storeRollCall(bill.id, "house", 253, utcDaysAgo(3));

      const res = await invokeCron(GET);
      const body = await res.json();
      expect(body.healthy).toBe(false);
      // Nor have we read that the Senate blocked the bill: it says "introduced".
      const [vote, unread] = body.breaches;
      expect(body.breaches).toHaveLength(2);
      expect(unread.pipeline).toBe("bill-actions");
      expect(vote.pipeline).toBe("fetch-votes-senate");
      expect(vote.detail).toContain("#253");
      expect(vote.detail).toContain("senate_bill-7008-119");
    });

    it("flags a House one too, as the bill's latest action or in its history", async () => {
      await seedFreshCursors();
      const rule = await seedVotedBill({
        billId: "house_resolution-5-119",
        billType: "house_resolution",
        currentStatus: "passed_simpleres",
        lastActionRefreshAt: new Date(),
        latestActionText:
          "On agreeing to the resolution Agreed to by the Yeas and Nays: 217 - 211 (Roll no. 253).",
        latestActionDate: utcDaysAgo(3),
      });
      await storeLatestAction(rule);
      await getTestPrisma().billAction.create({
        data: {
          billId: rule.id,
          actionDate: utcDaysAgo(3),
          chamber: "House",
          text: "On ordering the previous question Agreed to by the Yeas and Nays: 216 - 213 (Roll No. 252).",
        },
      });
      // The Senate's roll call 253 that day is a different vote.
      await storeRollCall(rule.id, "senate", 253, utcDaysAgo(3));

      const body = await (await invokeCron(GET)).json();
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("fetch-votes-house");
      expect(body.breaches[0].detail).toMatch(
        /^2 House roll calls .*#252.*#253/,
      );

      await storeRollCall(rule.id, "house", 252, utcDaysAgo(3));
      await storeRollCall(rule.id, "house", 253, utcDaysAgo(3));
      expect((await (await invokeCron(GET)).json()).breaches).toEqual([]);
    });

    it("reads them from a bill's action history as well", async () => {
      await seedFreshCursors();
      // The vote is no longer the bill's latest action.
      const bill = await seedVotedBill({
        latestActionText: "Message on Senate action sent to the House.",
        latestActionDate: utcDaysAgo(2),
      });
      await getTestPrisma().billAction.createMany({
        data: [
          {
            billId: bill.id,
            actionDate: utcDaysAgo(3),
            chamber: "Senate",
            text: "Passed Senate with an amendment by Yea-Nay Vote. 68 - 30. Record Vote Number: 260.",
          },
          {
            billId: bill.id,
            actionDate: utcDaysAgo(2),
            chamber: "Senate",
            text: "Message on Senate action sent to the House.",
          },
        ],
      });

      const res = await invokeCron(GET);
      const body = await res.json();
      expect(body.healthy).toBe(false);
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("fetch-votes-senate");
      expect(body.breaches[0].detail).toContain("#260");
    });

    it("stays healthy once the roll call is stored", async () => {
      await seedFreshCursors();
      const bill = await seedVotedBill({
        latestActionText: cloture(253),
        latestActionDate: utcDaysAgo(3),
      });
      await storeLatestAction(bill);
      await storeRollCall(bill.id, "senate", 253, utcDaysAgo(3));

      const res = await invokeCron(GET);
      const body = await res.json();
      expect(body.healthy).toBe(true);
      expect(body.breaches).toEqual([]);
    });

    it("stays healthy through a recess", async () => {
      await seedFreshCursors();
      // The Senate's last vote before leaving town, stored.
      const last = await seedVotedBill({
        latestActionText: cloture(251),
        latestActionDate: utcDaysAgo(5),
      });
      await storeLatestAction(last);
      await storeRollCall(last.id, "senate", 251, utcDaysAgo(5));
      // An older vote that never made it in: past the lookback, so it's
      // backfill territory now, not a stall to page about all recess.
      await seedVotedBill({
        latestActionText: cloture(240),
        latestActionDate: utcDaysAgo(20),
      });

      const res = await invokeCron(GET);
      const body = await res.json();
      expect(body.healthy).toBe(true);
      expect(body.breaches).toEqual([]);
    });

    it("waits for the source to publish a new vote", async () => {
      await seedFreshCursors();
      // Yesterday's vote: Voteview publishes overnight, so it isn't due yet.
      await seedVotedBill({
        latestActionText: cloture(253),
        latestActionDate: utcDaysAgo(1),
      });

      const res = await invokeCron(GET);
      const body = await res.json();
      expect(body.healthy).toBe(true);
      expect(body.breaches).toEqual([]);
    });
  });

  describe("the scheduler", () => {
    it("flags a tick that has never run", async () => {
      await getTestPrisma().ingestCursor.createMany({
        data: [
          { key: "fetch-bills", cursor: new Date() },
          { key: "fetch-votes-house", cursor: new Date() },
          { key: "fetch-votes-senate", cursor: new Date() },
        ],
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(false);
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("cron-tick");
      expect(body.breaches[0].detail).toContain("never run");
    });

    it("flags a scheduled job that has stopped succeeding", async () => {
      await seedFreshCursors();
      await getTestPrisma().cronJob.create({
        data: {
          name: "backfill-bill-actions",
          lastStartedAt: new Date(),
          lastSuccessAt: new Date(Date.now() - 8 * 3_600_000),
          lastStatus: "error",
          lastHttpStatus: 500,
          lastResponse: '{"ok":false,"error":"boom"}',
          consecutiveFailures: 8,
        },
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(false);
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("backfill-bill-actions job");
      expect(body.breaches[0].detail).toContain("boom");
    });
  });

  describe("bill status after a vote on passage", () => {
    async function rollCall(
      billId: number,
      opts: { yea: number; nay: number; hoursAgo: number; category?: string },
    ) {
      // Stored as Eastern wall-clock time in UTC fields, as fetch-votes does.
      const castAt = new Date(Date.now() - opts.hoursAgo * 3_600_000);
      const votedAt = new Date(
        `${castAt.toLocaleString("sv-SE", { timeZone: "America/New_York" }).replace(" ", "T")}Z`,
      );
      const ballots = [
        ...Array(opts.yea).fill("Yea"),
        ...Array(opts.nay).fill("Nay"),
      ];
      for (const vote of ballots) {
        const member = await seedRepresentative();
        await getTestPrisma().representativeVote.create({
          data: {
            representativeId: member.id,
            billId,
            vote,
            rollCallNumber: 333,
            chamber: "house",
            votedAt,
            category: opts.category ?? "passage",
          },
        });
      }
    }

    function seedQuietBill(overrides: Parameters<typeof seedBill>[0] = {}) {
      return seedBill({
        billId: "house_bill-185-119",
        currentStatus: "introduced",
        currentStatusDate: new Date("2025-01-03"),
        lastMetadataRefreshAt: new Date(),
        ...overrides,
      });
    }

    it("flags a bill the House passed over a day ago that still shows introduced", async () => {
      await seedFreshCursors();
      const bill = await seedQuietBill();
      await rollCall(bill.id, { yea: 5, nay: 1, hoursAgo: 30 });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(false);
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("bill-status");
      expect(body.breaches[0].detail).toContain(
        "house_bill-185-119 (House roll 333, 5–1",
      );
    });

    it("gives Congress.gov a day to list the vote", async () => {
      await seedFreshCursors();
      const bill = await seedQuietBill();
      await rollCall(bill.id, { yea: 5, nay: 1, hoursAgo: 22 });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(true);
    });

    /** The vote's row in the bill's actions, as Congress.gov words it. */
    const storeAction = (billId: number, text: string, hoursAgo = 30) => {
      const day = new Date(Date.now() - hoursAgo * 3_600_000);
      day.setUTCHours(0, 0, 0, 0);
      return getTestPrisma().billAction.create({
        data: { billId, actionDate: day, text, actionType: "Floor" },
      });
    };

    it("stays healthy once the status caught up", async () => {
      await seedFreshCursors();
      const bill = await seedQuietBill({
        currentStatus: "pass_over_house",
        currentStatusDate: new Date(Date.now() - 30 * 3_600_000),
      });
      await rollCall(bill.id, { yea: 5, nay: 1, hoursAgo: 30 });
      await storeAction(
        bill.id,
        "On passage Passed by the Yeas and Nays: 5 - 1 (Roll no. 333).",
      );

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(true);
    });

    it("stays healthy when the vote failed and we've read it", async () => {
      await seedFreshCursors();
      const bill = await seedQuietBill();
      await rollCall(bill.id, {
        yea: 3,
        nay: 2,
        hoursAgo: 30,
        category: "passage_suspension",
      });
      const text =
        "On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 3 - 2 (Roll no.";

      // Roll 33 isn't roll 333, and neither is the vote on another day.
      await storeAction(bill.id, `${text} 33).`);
      await storeAction(bill.id, `${text} 333).`, 24 * 9);
      const before = await (await invokeCron(GET)).json();
      expect(before.healthy).toBe(false);
      expect(before.breaches[0].pipeline).toBe("bill-status");

      await storeAction(bill.id, `${text} 333).`);
      const after = await (await invokeCron(GET)).json();
      expect(after.healthy).toBe(true);
    });

    it("flags a status we read and didn't understand", async () => {
      await seedFreshCursors();
      const bill = await seedQuietBill();
      await rollCall(bill.id, { yea: 5, nay: 1, hoursAgo: 30 });
      await storeAction(bill.id, "The House did the thing (Roll no. 333).");

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(false);
      expect(body.breaches[0].pipeline).toBe("bill-status");
    });
  });

  describe("a latest action we haven't read", () => {
    const utcDay = (daysAgo: number) => {
      const d = new Date(Date.now() - daysAgo * 86_400_000);
      d.setUTCHours(0, 0, 0, 0);
      return d;
    };
    const seedSigned = (overrides: Parameters<typeof seedBill>[0] = {}) =>
      seedBill({
        billId: "house_bill-1520-119",
        billType: "house_bill",
        currentStatus: "pass_back_house",
        currentStatusDate: utcDay(20),
        latestActionText: "Signed by President.",
        latestActionDate: utcDay(4),
        lastActionRefreshAt: utcDay(3),
        lastMetadataRefreshAt: new Date(),
        ...overrides,
      });

    it("flags a bill that was signed days ago and still says passed", async () => {
      await seedFreshCursors();
      await seedSigned();

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(false);
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("bill-actions");
      expect(body.breaches[0].detail).toContain("house_bill-1520-119");
    });

    it("stays healthy once we've read the action, whatever the status", async () => {
      await seedFreshCursors();
      // "Presented to President" leaves a bill at passed_bill, correctly.
      const bill = await seedSigned({
        currentStatus: "passed_bill",
        latestActionText: "Presented to President.",
      });
      await getTestPrisma().billAction.create({
        data: {
          billId: bill.id,
          actionDate: utcDay(4),
          text: "Presented to President.",
        },
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(true);
    });

    it("ignores introduced bills with an unread hearing or referral", async () => {
      await seedFreshCursors();
      await seedSigned({
        currentStatus: "introduced",
        latestActionText: "Subcommittee Hearings Held",
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(true);
    });
  });

  describe("bill content after a status change", () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
    const seedPassedBill = (readAt: Date) =>
      seedBill({
        billId: "house_bill-185-119",
        currentStatus: "passed_bill",
        currentStatusDate: daysAgo(7),
        contentReadAt: readAt,
        // Keeps the refresh-bill-metadata stall check quiet.
        lastMetadataRefreshAt: new Date(),
      });

    it("flags a bill that passed and hasn't been read since", async () => {
      await seedFreshCursors();
      await seedPassedBill(daysAgo(90));

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(false);
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("bill-content");
      expect(body.breaches[0].detail).toContain("house_bill-185-119");
    });

    it("gives the job time when the status itself reached us late", async () => {
      await seedFreshCursors();
      const bill = await seedPassedBill(daysAgo(90));
      await getTestPrisma().bill.update({
        where: { id: bill.id },
        data: { lastActionRefreshAt: new Date() },
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(true);
    });

    it("stays healthy once it has", async () => {
      await seedFreshCursors();
      await seedPassedBill(new Date());

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(true);
    });
  });

  describe("bills we don't have", () => {
    const seedLastComplete = (hoursAgo: number) =>
      getTestPrisma().ingestCursor.create({
        data: {
          key: "backfill-missing-bills",
          cursor: new Date(Date.now() - hoursAgo * 3_600_000),
        },
      });

    it("flags some that have been missing for over two days", async () => {
      await seedFreshCursors();
      await seedLastComplete(50);
      // The job itself is well: it runs, and still can't get them.
      await getTestPrisma().cronJob.create({
        data: {
          name: "backfill-missing-bills",
          lastStartedAt: new Date(),
          lastSuccessAt: new Date(),
          lastStatus: "ok",
          lastResponse:
            '{"stillMissing":2,"examples":["senate_bill-1241-119"]}',
        },
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(false);
      expect(body.breaches).toHaveLength(1);
      expect(body.breaches[0].pipeline).toBe("missing-bills");
      expect(body.breaches[0].detail).toContain("senate_bill-1241-119");
    });

    it("gives the job two days to bring them in", async () => {
      await seedFreshCursors();
      await seedLastComplete(40);

      const body = await (await invokeCron(GET)).json();
      expect(body.healthy).toBe(true);
    });
  });
});
