import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { delay, http, HttpResponse } from "msw";
import { GET } from "@/app/api/cron/backfill-bill-actions/route";
import { FIRST_LAW_CONGRESS } from "@/lib/congress-api";
import { getCurrentCongress } from "@/lib/momentum";
import { server } from "../msw-server";
import { getTestPrisma } from "../db";
import { seedBill, seedRepresentative } from "../fixtures";
import { invokeCron } from "../invoke";

const ACTIONS_URL = "https://api.congress.gov/v3/bill/119/hr/185/actions";

const action = (
  actionDate: string,
  text: string,
  chamber = "House floor actions",
) => ({
  actionDate,
  text,
  type: "Floor",
  sourceSystem: { name: chamber },
});

const INTRODUCED = action(
  "2025-01-03",
  "Introduced in House",
  "House floor actions",
);
const PASSED = action(
  "2026-12-01",
  "On passage Passed by the Yeas and Nays: 419 - 4 (Roll no. 333).",
);
const RECEIVED = action("2026-12-02", "Received in the Senate.", "Senate");

function serveActions(actions: unknown[]) {
  server.use(
    http.get(ACTIONS_URL, () =>
      HttpResponse.json({ actions, pagination: { count: actions.length } }),
    ),
  );
}

/** H.R. 185 the morning after the vote: roll call linked, status stale. */
async function seedPassedButStale() {
  const bill = await seedBill({
    billId: "house_bill-185-119",
    billType: "house_bill",
    currentStatus: "introduced",
    currentStatusDate: new Date("2025-01-03"),
  });
  const member = await seedRepresentative();
  await getTestPrisma().representativeVote.create({
    data: {
      representativeId: member.id,
      billId: bill.id,
      vote: "Yea",
      rollCallNumber: 333,
      chamber: "house",
      votedAt: new Date("2026-12-01T23:01:00Z"),
      category: "passage",
    },
  });
  return bill;
}

/** Set the clock to `hour` UTC on a day in December 2026: most bills here are
 *  the 119th Congress's, and the job treats those of the sitting Congress
 *  differently. Only Date is faked: the database client and MSW need real
 *  timers. */
function setHour(hour: number) {
  const now = new Date("2026-12-15T00:00:20Z");
  now.setUTCHours(hour);
  vi.useFakeTimers({ now, toFake: ["Date"] });
}

describe("GET /api/cron/backfill-bill-actions", () => {
  // An hour whose run searches old votes and actions too.
  beforeEach(() => setHour(12));
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("returns ok with nothing to process when no eligible bills exist", async () => {
    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.processed).toBe(0);
    expect(body.remaining).toBe(0);
  });

  it("inserts BillAction rows and stamps lastActionRefreshAt for an eligible live bill", async () => {
    const bill = await seedBill({
      billId: "house_bill-30-119",
      momentumTier: "ACTIVE",
      billType: "house_bill",
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/30/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-03-01",
              text: "Introduced in House",
              type: "IntroReferral",
              sourceSystem: { name: "House floor actions" },
            },
            {
              actionDate: "2026-03-15",
              text: "Referred to Committee",
              type: "Committee",
              sourceSystem: { name: "House committee actions" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(1);

    const actions = await getTestPrisma().billAction.findMany({
      where: { billId: bill.id },
      orderBy: { actionDate: "asc" },
    });
    expect(actions).toHaveLength(2);
    expect(actions[0].text).toBe("Introduced in House");
    expect(actions[1].chamber).toBe("House");

    // lastActionRefreshAt was stamped, so the bill drops out of the
    // pool until the cooldown elapses.
    const refreshed = await getTestPrisma().bill.findUnique({
      where: { id: bill.id },
    });
    expect(refreshed?.lastActionRefreshAt).not.toBeNull();
  });

  it("re-picks a bill once its lastActionRefreshAt is older than the cooldown", async () => {
    // Bill refreshed 12h ago, cooldown is 6h — should re-enter the
    // pool on the next run.
    const stale = new Date(Date.now() - 12 * 60 * 60 * 1000);
    const bill = await seedBill({
      billId: "house_bill-31-119",
      momentumTier: "ACTIVE",
      billType: "house_bill",
      lastActionRefreshAt: stale,
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/31/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-04-01",
              text: "Reported by committee",
              type: "Committee",
              sourceSystem: { name: "House committee actions" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.processed).toBe(1);

    const refreshed = await getTestPrisma().bill.findUnique({
      where: { id: bill.id },
    });
    // Stamp moved forward.
    expect(refreshed?.lastActionRefreshAt?.getTime()).toBeGreaterThan(
      stale.getTime(),
    );
  });

  it("skips bills inside the refresh cooldown window", async () => {
    const recent = new Date(Date.now() - 1 * 60 * 60 * 1000); // 1h ago
    await seedBill({
      billId: "house_bill-32-119",
      momentumTier: "ACTIVE",
      billType: "house_bill",
      lastActionRefreshAt: recent,
    });

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.processed).toBe(0);
    expect(body.remaining).toBe(0);
  });

  it("reconciles currentStatus when congress.gov shows a chamber passed but GovTrack still says reported", async () => {
    // The Farm Bill regression. Bill is "reported" in our DB; congress.gov
    // actions show the House passed it on the floor. Cron must lift the
    // status to pass_over_house, advance currentStatusDate, and write the
    // passage as the latestActionText.
    const bill = await seedBill({
      billId: "house_bill-7567-119",
      billType: "house_bill",
      currentStatus: "reported",
      currentStatusDate: new Date("2026-03-05"),
      latestActionDate: new Date("2026-03-05"),
      latestActionText:
        "Ordered to be Reported (Amended) by the Yeas and Nays: 34 - 17.",
      momentumTier: "ACTIVE",
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/7567/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-03-05",
              text: "Ordered to be Reported (Amended) by the Yeas and Nays: 34 - 17.",
              type: "Committee",
              sourceSystem: { name: "House committee actions" },
            },
            {
              actionDate: "2026-04-30",
              text: "On passage Passed by the Yeas and Nays: 224 - 200.",
              type: "Floor",
              sourceSystem: { name: "House floor actions" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.statusesReconciled).toBe(1);
    expect(body.latestActionUpdated).toBe(1);

    const after = await getTestPrisma().bill.findUnique({
      where: { id: bill.id },
    });
    expect(after?.currentStatus).toBe("pass_over_house");
    expect(after?.currentStatusDate?.toISOString().slice(0, 10)).toBe(
      "2026-04-30",
    );
    expect(after?.latestActionText).toMatch(/On passage Passed/);
  });

  it("advances latestActionText without changing status when status is already correct", async () => {
    // pass_over_house bill that gets a new procedural action in the
    // Senate. Status stays correct; latestAction must update.
    const bill = await seedBill({
      billId: "house_bill-40-119",
      billType: "house_bill",
      currentStatus: "pass_over_house",
      currentStatusDate: new Date("2026-04-30"),
      latestActionDate: new Date("2026-04-30"),
      latestActionText: "On passage Passed by the Yeas and Nays: 224 - 200.",
      momentumTier: "ACTIVE",
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/40/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-04-30",
              text: "On passage Passed by the Yeas and Nays: 224 - 200.",
              type: "Floor",
              sourceSystem: { name: "House floor actions" },
            },
            {
              actionDate: "2026-05-05",
              text: "Received in the Senate and read twice.",
              type: "Floor",
              sourceSystem: { name: "Senate" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.statusesReconciled).toBe(0);
    expect(body.latestActionUpdated).toBe(1);

    const after = await getTestPrisma().bill.findUnique({
      where: { id: bill.id },
    });
    expect(after?.currentStatus).toBe("pass_over_house"); // unchanged
    expect(after?.latestActionText).toMatch(/Received in the Senate/);
  });

  it("stamps lastActionRefreshAt even when congress.gov returns no actions", async () => {
    // A freshly-introduced bill whose actions endpoint returns empty.
    // We still need to mark the refresh so it doesn't permanently
    // monopolize the NULL-first head of the queue.
    const bill = await seedBill({
      billId: "house_bill-50-119",
      billType: "house_bill",
      momentumTier: "ACTIVE",
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/50/actions", () =>
        HttpResponse.json({ actions: [] }),
      ),
    );

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.processed).toBe(1);

    const after = await getTestPrisma().bill.findUnique({
      where: { id: bill.id },
    });
    expect(after?.lastActionRefreshAt).not.toBeNull();
  });

  it("is idempotent on a second run within the cooldown", async () => {
    await seedBill({
      billId: "house_bill-31-119",
      momentumTier: "ACTIVE",
      billType: "house_bill",
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/31/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-03-01",
              text: "Introduced in House",
              type: "IntroReferral",
              sourceSystem: { name: "House" },
            },
          ],
        }),
      ),
    );

    await invokeCron(GET);
    // Second run within the cooldown: the bill we just refreshed must
    // drop out of the pool, and the action upsert must not duplicate.
    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.processed).toBe(0);
    expect(await getTestPrisma().billAction.count()).toBe(1);
  });

  it("excludes enacted bills from the pool", async () => {
    await seedBill({
      billId: "house_bill-60-119",
      billType: "house_bill",
      currentStatus: "enacted_signed",
      momentumTier: "ENACTED",
    });
    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.processed).toBe(0);
    expect(body.remaining).toBe(0);
  });

  it("priority pass picks bills with an unread vote even if mis-tiered", async () => {
    // A DEAD-tier bill (would normally be excluded) where the chamber
    // has clearly passed it — the only reason it's tagged DEAD is the
    // upstream status didn't advance. Priority pass must surface it.
    const prisma = getTestPrisma();
    const mistiered = await seedBill({
      billId: "house_bill-9001-119",
      billType: "house_bill",
      currentStatus: "introduced",
      currentStatusDate: new Date("2026-02-15"),
      momentumTier: "DEAD",
    });
    // Seed a representative + a passage vote that isn't in the bill's
    // stored actions — the priority filter looks for exactly this shape.
    const rep = await prisma.representative.create({
      data: {
        bioguideId: "P000001",
        firstName: "Priority",
        lastName: "Rep",
        state: "CA",
        district: "1",
        party: "Democrat",
        chamber: "representative",
        slug: "priority-rep-ca",
      },
    });
    await prisma.representativeVote.create({
      data: {
        billId: mistiered.id,
        representativeId: rep.id,
        vote: "Yea",
        chamber: "House",
        category: "passage",
        rollCallNumber: 42,
        votedAt: new Date("2026-04-30"),
      },
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/9001/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-04-30",
              text: "On passage Passed by the Yeas and Nays: 224 - 200.",
              type: "Floor",
              sourceSystem: { name: "House floor actions" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.priorityProcessed).toBe(1);
    expect(body.statusesReconciled).toBe(1);

    const after = await prisma.bill.findUnique({
      where: { id: mistiered.id },
    });
    expect(after?.currentStatus).toBe("pass_over_house");
    expect(after?.lastActionRefreshAt).not.toBeNull();
  });

  describe("a recorded vote we haven't read", () => {
    /** A bill nothing but its vote can select, and that vote. */
    async function seedVoted(opts: {
      status: string;
      statusDate: string;
      votedAt: string;
      roll: number;
      category?: string;
    }) {
      const bill = await seedBill({
        billId: `house_bill-${opts.roll}-119`,
        billType: "house_bill",
        currentStatus: opts.status,
        currentStatusDate: new Date(opts.statusDate),
        momentumTier: "DEAD",
      });
      const member = await seedRepresentative();
      await getTestPrisma().representativeVote.create({
        data: {
          billId: bill.id,
          representativeId: member.id,
          vote: "Yea",
          chamber: "house",
          category: opts.category ?? "passage",
          rollCallNumber: opts.roll,
          votedAt: new Date(opts.votedAt),
        },
      });
      return bill;
    }
    const serve = (number: number, actions: unknown[]) =>
      server.use(
        http.get(
          `https://api.congress.gov/v3/bill/119/hr/${number}/actions`,
          () => HttpResponse.json({ actions }),
        ),
      );
    const statusOf = async (id: number) =>
      (await getTestPrisma().bill.findUniqueOrThrow({ where: { id } }))
        .currentStatus;

    it("reads it even when the status is dated later", async () => {
      // H.R. 186 passed the House 414-0 in January 2025. It was imported that
      // December, dated by a Senate hearing, and said "Introduced" for a year.
      const bill = await seedVoted({
        status: "introduced",
        statusDate: "2025-12-09",
        votedAt: "2025-01-21T18:59:00Z",
        roll: 18,
      });
      serve(18, [
        action(
          "2025-01-21",
          "On motion to suspend the rules and pass the bill Agreed to by the Yeas and Nays: (2/3 required): 414 - 0 (Roll no. 18). (text: CR H237)",
        ),
        INTRODUCED,
      ]);

      const body = await (await invokeCron(GET)).json();
      expect(body.priorityProcessed).toBe(1);
      expect(await statusOf(bill.id)).toBe("pass_over_house");
    });

    it("reads one that failed", async () => {
      const bill = await seedVoted({
        status: "introduced",
        statusDate: "2026-12-08",
        votedAt: "2026-12-16T17:40:00Z",
        roll: 366,
        category: "passage_suspension",
      });
      serve(366, [
        action(
          "2026-12-16",
          "On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 205 - 216 (Roll no. 366).",
        ),
        INTRODUCED,
      ]);

      const body = await (await invokeCron(GET)).json();
      expect(body.priorityProcessed).toBe(1);
      expect(await statusOf(bill.id)).toBe("prov_kill_suspensionfailed");
    });

    it("leaves it alone once it's in the stored actions", async () => {
      const bill = await seedVoted({
        status: "pass_over_house",
        statusDate: "2026-04-15",
        votedAt: "2026-04-30T21:10:00Z",
        roll: 99,
      });
      await getTestPrisma().billAction.create({
        data: {
          billId: bill.id,
          actionDate: new Date("2026-04-30"),
          chamber: "House",
          // The Clerk writes "Roll no.", and twice in 2025 "Roll No."
          text: "On passage Passed by recorded vote: 224 - 200 (Roll No. 99).",
          actionType: "Floor",
        },
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.priorityProcessed).toBe(0);
    });
  });

  it("takes back a status that was never true", async () => {
    // H.R. 5658: a request to add sponsors was once read as passage.
    const bill = await seedBill({
      billId: "house_bill-5658-119",
      billType: "house_bill",
      currentStatus: "pass_over_house",
      currentStatusDate: new Date("2026-02-04"),
      latestActionDate: new Date("2026-02-04"),
      momentumTier: "STALLED",
    });
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/5658/actions", () =>
        HttpResponse.json({
          actions: [
            action(
              "2026-02-04",
              "ASSUMING FIRST SPONSORSHIP - Ms. Ocasio-Cortez asked unanimous consent that she may hereafter be considered as the first sponsor of H.R. 5658, a bill originally introduced by Representative Sherrill, for the purpose of adding cosponsors and requesting reprintings pursuant to clause 7 of rule XII. Agreed to without objection.",
            ),
            INTRODUCED,
          ],
        }),
      ),
    );

    const body = await (await invokeCron(GET)).json();
    expect(body.statusesReconciled).toBe(1);
    const after = await getTestPrisma().bill.findUniqueOrThrow({
      where: { id: bill.id },
    });
    expect(after.currentStatus).toBe("introduced");
  });

  describe("bills on Congress.gov's list of laws", () => {
    /** Set the clock to the full search that comes round to this Congress. */
    function setCongress(congress: number) {
      const THREE_HOURS = 3 * 3_600_000;
      const now = new Date();
      now.setUTCHours(12, 0, 20, 0);
      const count = getCurrentCongress(now) - FIRST_LAW_CONGRESS + 1;
      while (
        FIRST_LAW_CONGRESS +
          (Math.floor(now.getTime() / THREE_HOURS) % count) !==
        congress
      ) {
        now.setTime(now.getTime() - THREE_HOURS);
      }
      vi.useFakeTimers({ now, toFake: ["Date"] });
    }
    const serveLaws = (congress: number, bills: unknown[]) =>
      server.use(
        http.get(`https://api.congress.gov/v3/law/${congress}`, () =>
          HttpResponse.json({ bills, pagination: { count: bills.length } }),
        ),
      );
    // H.R. 5985, a veterans law of 2016. Its latest action is a referral dated
    // 20 days after it was signed, so nothing we store says it's law.
    const seedLaw = (overrides: Parameters<typeof seedBill>[0] = {}) =>
      seedBill({
        billId: "house_bill-5985-114",
        billType: "house_bill",
        congressNumber: 114,
        currentStatus: "introduced",
        currentStatusDate: new Date("2016-10-19"),
        momentumTier: "DEAD",
        latestActionText: "Referred to the Subcommittee on Military Personnel.",
        latestActionDate: new Date("2016-10-19"),
        ...overrides,
      });

    it("reads one we don't show as law", async () => {
      setCongress(114);
      const law = await seedLaw();
      serveLaws(114, [
        { type: "HR", number: "5985" },
        { type: "S", number: "1" },
      ]);
      server.use(
        http.get("https://api.congress.gov/v3/bill/114/hr/5985/actions", () =>
          HttpResponse.json({
            actions: [
              action(
                "2016-10-19",
                "Referred to the Subcommittee on Military Personnel.",
              ),
              action(
                "2016-09-29",
                "Became Public Law No: 114-228.",
                "Library of Congress",
              ),
              action(
                "2016-09-29",
                "Signed by President.",
                "Library of Congress",
              ),
            ],
          }),
        ),
      );

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(0);
      expect(body.lawsProcessed).toBe(1);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: law.id },
      });
      expect(after.currentStatus).toBe("enacted_signed");
    });

    it("leaves alone what we already show, or read this month", async () => {
      setCongress(114);
      await seedLaw({ currentStatus: "enacted_signed" });
      await seedLaw({
        billId: "house_bill-5986-114",
        lastActionRefreshAt: new Date(Date.now() - 10 * 24 * 3_600_000),
      });
      serveLaws(114, [
        { type: "HR", number: "5985" },
        { type: "HR", number: "5986" },
      ]);

      const body = await (await invokeCron(GET)).json();
      expect(body.lawsProcessed).toBe(0);
    });

    it("carries on when the list can't be read", async () => {
      setCongress(114);
      await seedBill({
        billId: "house_bill-61-119",
        billType: "house_bill",
        momentumTier: "ACTIVE",
      });
      server.use(
        http.get(
          "https://api.congress.gov/v3/law/114",
          () => new HttpResponse(null, { status: 503 }),
        ),
        http.get("https://api.congress.gov/v3/bill/119/hr/61/actions", () =>
          HttpResponse.json({ actions: [INTRODUCED] }),
        ),
      );

      const res = await invokeCron(GET);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.lawsProcessed).toBe(0);
      expect(body.processed).toBe(1);
    });
  });

  describe("working out every status again when the rules change", () => {
    const row = (billId: number, date: string, text: string) => ({
      billId,
      actionDate: new Date(date),
      text,
      actionType: "Floor",
      chamber: "House",
    });

    it("corrects them from the actions we hold, once", async () => {
      const db = getTestPrisma();
      // Settled bills, which no other pass reads.
      const tabled = await seedBill({
        billId: "house_resolution-539-119",
        billType: "house_resolution",
        currentStatus: "passed_simpleres",
        currentStatusDate: new Date("2025-09-03"),
        latestActionDate: new Date("2025-09-03"),
        momentumTier: "ENACTED",
      });
      const unsigned = await seedBill({
        billId: "senate_bill-629-119",
        billType: "senate_bill",
        currentStatus: "enacted_signed",
        currentStatusDate: new Date("2026-07-01"),
        latestActionDate: new Date("2026-07-01"),
        momentumTier: "ENACTED",
      });
      const oldLaw = await seedBill({
        billId: "house_bill-2978-101",
        billType: "house_bill",
        congressNumber: 101,
        currentStatus: "enacted_signed",
        momentumTier: "ENACTED",
      });
      const right = await seedBill({
        billId: "house_bill-3633-119",
        billType: "house_bill",
        currentStatus: "pass_over_house",
        momentumTier: "DEAD",
      });
      await db.bill.updateMany({ data: { momentumComputedAt: new Date() } });
      await db.billAction.createMany({
        data: [
          row(tabled.id, "2025-06-24", "Submitted in House"),
          row(
            tabled.id,
            "2025-09-03",
            "On motion to table Agreed to by the Yeas and Nays: 215 - 207, 2 Present (Roll no. 223).",
          ),
          row(
            unsigned.id,
            "2026-07-01",
            "Sent to Archivist of the United States unsigned.",
          ),
          row(unsigned.id, "2026-07-01", "Became Public Law No: 119-99."),
          row(oldLaw.id, "1989-10-28", "Became Public Law No: 101-131."),
          row(
            oldLaw.id,
            "1989-10-28",
            "Sent to Archivist of the United States unsigned.",
          ),
          row(right.id, "2025-05-29", "Introduced in House"),
          row(
            right.id,
            "2025-07-17",
            "On passage Passed by the Yeas and Nays: 294 - 134 (Roll no. 199).",
          ),
        ],
      });
      const get = (id: number) => db.bill.findUniqueOrThrow({ where: { id } });

      const first = await (await invokeCron(GET)).json();
      expect(first.statusesRechecked).toBe(4);
      expect(first.recheckCorrected).toBe(3);
      expect(await get(tabled.id)).toMatchObject({
        currentStatus: "fail_originating_house",
        currentStatusDate: new Date("2025-09-03"),
        // So the next momentum run gives it the right tier.
        momentumComputedAt: null,
      });
      expect((await get(unsigned.id)).currentStatus).toBe("enacted_tendayrule");
      expect((await get(oldLaw.id)).currentStatus).toBe("enacted_tendayrule");
      expect(await get(right.id)).toMatchObject({
        currentStatus: "pass_over_house",
        momentumComputedAt: expect.any(Date),
      });

      const second = await (await invokeCron(GET)).json();
      expect(second.statusesRechecked).toBe(0);
    });

    it("leaves a status alone when the actions are out of date", async () => {
      const bill = await seedBill({
        billId: "house_bill-7613-119",
        billType: "house_bill",
        currentStatus: "passed_bill",
        latestActionDate: new Date("2026-12-22"),
        momentumTier: "ENACTED",
      });
      await getTestPrisma().billAction.createMany({
        data: [
          row(bill.id, "2026-02-20", "Introduced in House"),
          row(
            bill.id,
            "2026-04-14",
            "Passed House: On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays: (2/3 required): 396 - 10 (Roll no. 110).",
          ),
        ],
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.recheckCorrected).toBe(0);
    });

    it("has time for it however long the reads took", async () => {
      const db = getTestPrisma();
      await seedBill({
        billId: "house_bill-62-119",
        billType: "house_bill",
        momentumTier: "ACTIVE",
      });
      const tabled = await seedBill({
        billId: "house_resolution-539-119",
        billType: "house_resolution",
        currentStatus: "passed_simpleres",
        momentumTier: "ENACTED",
      });
      await db.billAction.createMany({
        data: [
          row(tabled.id, "2025-06-24", "Submitted in House"),
          row(tabled.id, "2025-09-03", "Laid on the table."),
        ],
      });
      server.use(
        http.get("https://api.congress.gov/v3/bill/119/hr/62/actions", () => {
          vi.setSystemTime(Date.now() + 60_000);
          return HttpResponse.json({ actions: [INTRODUCED] });
        }),
      );

      const body = await (await invokeCron(GET)).json();
      expect(body.processed).toBe(1);
      expect(body.recheckCorrected).toBe(1);
      const after = await db.bill.findUniqueOrThrow({
        where: { id: tabled.id },
      });
      expect(after.currentStatus).toBe("fail_originating_house");
    });

    it("goes on from where it stopped when time runs out", async () => {
      const db = getTestPrisma();
      for (const congress of [119, 118, 117]) {
        const bill = await seedBill({
          billId: `house_resolution-9-${congress}`,
          billType: "house_resolution",
          congressNumber: congress,
          currentStatus: "passed_simpleres",
          momentumTier: "ENACTED",
        });
        await db.billAction.createMany({
          data: [
            row(bill.id, "2022-02-01", "Submitted in House"),
            row(bill.id, "2022-02-02", "Laid on the table."),
          ],
        });
      }
      const { recheckStatuses } = await import("@/lib/recheck-bill-statuses");

      // Time for one Congress: the clock passes the deadline as it's saved.
      const start = Date.now();
      const slow = db.$extends({
        query: {
          ingestCursor: {
            async upsert({ args, query }) {
              const saved = await query(args);
              vi.setSystemTime(start + 60_000);
              return saved;
            },
          },
        },
      }) as unknown as typeof db;
      expect(await recheckStatuses(slow, start + 30_000)).toEqual({
        checked: 1,
        corrected: 1,
        finished: false,
      });
      const rest = await recheckStatuses(db, Date.now() + 30_000);
      expect(rest).toEqual({ checked: 2, corrected: 2, finished: true });
      expect(
        await db.bill.count({ where: { currentStatus: "passed_simpleres" } }),
      ).toBe(0);
    });
  });

  describe("retry wait for a bill with a passing vote", () => {
    const MINUTE_MS = 60_000;
    const HOUR_MS = 60 * MINUTE_MS;

    /**
     * A DEAD-tier bill (so only the priority pass can pick it) still shown
     * as introduced after a passage vote, last refreshed `refreshedAgoMs`
     * ago, before Congress.gov listed the vote.
     */
    async function seedVotedBill(
      number: number,
      votedAgoMs: number,
      refreshedAgoMs: number,
    ) {
      const bill = await seedBill({
        billId: `house_bill-${number}-119`,
        billType: "house_bill",
        currentStatus: "introduced",
        currentStatusDate: new Date("2025-01-03"),
        momentumTier: "DEAD",
        lastActionRefreshAt: new Date(Date.now() - refreshedAgoMs),
      });
      const member = await seedRepresentative();
      await getTestPrisma().representativeVote.create({
        data: {
          representativeId: member.id,
          billId: bill.id,
          vote: "Yea",
          rollCallNumber: number,
          chamber: "house",
          votedAt: new Date(Date.now() - votedAgoMs),
          category: "passage",
        },
      });
      server.use(
        http.get(
          `https://api.congress.gov/v3/bill/119/hr/${number}/actions`,
          () =>
            HttpResponse.json({
              actions: [INTRODUCED],
              pagination: { count: 1 },
            }),
        ),
      );
      return bill;
    }

    it("retries a recent vote after 45 minutes, not 6 hours", async () => {
      // S. 675, Dec 2026: refreshed 7 minutes before Congress.gov listed
      // the House vote, then left for 6 hours under the routine cooldown.
      const bill = await seedVotedBill(9101, 20 * HOUR_MS, 50 * MINUTE_MS);
      const before = Date.now();

      const body = await (await invokeCron(GET)).json();
      expect(body.priorityProcessed).toBe(1);

      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: bill.id },
      });
      expect(after.lastActionRefreshAt!.getTime()).toBeGreaterThanOrEqual(
        before,
      );
    });

    it("doesn't retry a recent vote refreshed under 45 minutes ago", async () => {
      await seedVotedBill(9102, 20 * HOUR_MS, 10 * MINUTE_MS);

      const body = await (await invokeCron(GET)).json();
      expect(body.priorityProcessed).toBe(0);
      expect(body.processed).toBe(0);
    });

    it("keeps the 6-hour cooldown for a vote older than the watchdog's window", async () => {
      // A mismatch this old is one the action log can't explain; retrying
      // it hourly would only crowd out the routine pass.
      await seedVotedBill(9103, 30 * 24 * HOUR_MS, 50 * MINUTE_MS);
      const due = await seedVotedBill(9104, 30 * 24 * HOUR_MS, 7 * HOUR_MS);

      const body = await (await invokeCron(GET)).json();
      expect(body.priorityProcessed).toBe(1);

      const refreshed = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: due.id },
      });
      expect(refreshed.lastActionRefreshAt!.getTime()).toBeGreaterThan(
        Date.now() - MINUTE_MS,
      );
    });
  });

  it("evidence pass reconciles a signed law that was tiered DEAD at 'introduced'", async () => {
    // The Laken Riley Act shape: imported after it was signed, computed
    // DEAD on arrival, never action-refreshed — so neither the routine
    // pool (live tiers) nor the vote-priority pass ever reached it.
    // refresh-bill-metadata had kept latestActionText current, though.
    const prisma = getTestPrisma();
    const law = await seedBill({
      billId: "senate_bill-5-119",
      billType: "senate_bill",
      currentStatus: "introduced",
      currentStatusDate: new Date("2025-01-06"),
      momentumTier: "DEAD",
      latestActionText: "Became Public Law No: 119-1.",
      latestActionDate: new Date("2025-01-29"),
    });
    await prisma.bill.update({
      where: { id: law.id },
      data: { momentumComputedAt: new Date("2026-01-01") },
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/119/s/5/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2025-01-29",
              text: "Became Public Law No: 119-1.",
              type: "BecameLaw",
              sourceSystem: { name: "Library of Congress" },
            },
            {
              actionDate: "2025-01-29",
              text: "Signed by President.",
              type: "President",
              sourceSystem: { name: "Library of Congress" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.evidenceProcessed).toBe(1);
    expect(body.statusesReconciled).toBe(1);

    const after = await prisma.bill.findUnique({ where: { id: law.id } });
    expect(after?.currentStatus).toBe("enacted_signed");
    expect(after?.lastActionRefreshAt).not.toBeNull();
    // Queued for compute-momentum so the DEAD tier doesn't linger.
    expect(after?.momentumComputedAt).toBeNull();
  });

  describe("unread latest actions", () => {
    const HOUR_MS = 3_600_000;
    const utcDay = (daysAgo: number) => {
      const d = new Date(Date.now() - daysAgo * 24 * HOUR_MS);
      d.setUTCHours(0, 0, 0, 0);
      return d;
    };
    const iso = (d: Date) => d.toISOString().slice(0, 10);

    function serve(path: string, actions: unknown[]) {
      let calls = 0;
      server.use(
        http.get(`https://api.congress.gov/v3/bill/${path}/actions`, () => {
          calls++;
          return HttpResponse.json({
            actions,
            pagination: { count: actions.length },
          });
        }),
      );
      return () => calls;
    }

    it("reads a signature posted after we last looked, though it's dated before", async () => {
      // H.R. 1520, the funding bill of Dec 2026: we read its actions on the
      // day it was signed, before Congress.gov listed the signature. The day
      // it's dated starts before that read, so it used to count as read.
      const bill = await seedBill({
        billId: "house_bill-1520-119",
        billType: "house_bill",
        currentStatus: "pass_back_house",
        currentStatusDate: utcDay(4),
        momentumTier: "DORMANT",
        latestActionText: "Signed by President.",
        latestActionDate: utcDay(3),
        lastActionRefreshAt: new Date(utcDay(3).getTime() + 13 * HOUR_MS),
      });
      serve("119/hr/1520", [
        action(iso(utcDay(3)), "Signed by President.", "Library of Congress"),
        action("2025-02-24", "Introduced in House"),
      ]);

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(1);
      expect(body.statusesReconciled).toBe(1);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: bill.id },
      });
      expect(after.currentStatus).toBe("enacted_signed");
    });

    it("reads a bill past its own chamber when the other one passes it", async () => {
      // Passed by voice vote, so there's no roll call to notice it by.
      const text =
        "Passed/agreed to in Senate: Passed Senate without amendment by Voice Vote.";
      const bill = await seedBill({
        billId: "house_bill-24-119",
        billType: "house_bill",
        currentStatus: "pass_over_house",
        currentStatusDate: utcDay(200),
        momentumTier: "DORMANT",
        latestActionText: text,
        latestActionDate: utcDay(1),
        lastActionRefreshAt: utcDay(10),
      });
      serve("119/hr/24", [
        action(iso(utcDay(1)), text, "Library of Congress"),
        action(
          iso(utcDay(200)),
          "Passed/agreed to in House: On passage Passed by voice vote.",
          "Library of Congress",
        ),
      ]);

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(1);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: bill.id },
      });
      expect(after.currentStatus).toBe("passed_bill");
    });

    it.each([
      "Motion to reconsider laid on the table Agreed to without objection.",
      "Held at the desk.",
    ])("takes %j as a sign an introduced bill passed", async (text) => {
      // Older than the window in which any unread action is read, so only
      // what it says can select it.
      const bill = await seedBill({
        billId: "senate_bill-380-119",
        billType: "senate_bill",
        currentStatus: "introduced",
        momentumTier: "DEAD",
        latestActionText: text,
        latestActionDate: utcDay(90),
        lastActionRefreshAt: utcDay(100),
      });
      serve("119/s/380", [
        action(iso(utcDay(90)), text),
        action(
          iso(utcDay(91)),
          "Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.",
          "Library of Congress",
        ),
      ]);

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(1);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: bill.id },
      });
      expect(after.currentStatus).toBe("pass_over_senate");
    });

    it("reads a bill once, not again until a newer action arrives", async () => {
      await seedBill({
        billId: "house_bill-22-119",
        billType: "house_bill",
        currentStatus: "introduced",
        momentumTier: "DEAD",
        latestActionText: "Subcommittee Hearings Held",
        latestActionDate: utcDay(5),
        lastActionRefreshAt: utcDay(8),
      });
      const calls = serve("119/hr/22", [
        action(iso(utcDay(5)), "Subcommittee Hearings Held"),
      ]);

      expect((await (await invokeCron(GET)).json()).evidenceProcessed).toBe(1);
      // Past the cooldown, so only the stored action keeps it out.
      await getTestPrisma().bill.updateMany({
        data: { lastActionRefreshAt: new Date(Date.now() - 7 * HOUR_MS) },
      });
      expect((await (await invokeCron(GET)).json()).evidenceProcessed).toBe(0);
      expect(calls()).toBe(1);

      await getTestPrisma().bill.updateMany({
        data: {
          latestActionText:
            "Subcommittee Consideration and Mark-up Session Held",
          latestActionDate: utcDay(1),
        },
      });
      expect((await (await invokeCron(GET)).json()).evidenceProcessed).toBe(1);
    });

    it("retries a failed read after the cooldown, not every run", async () => {
      // H.R. 1501, Dec 2026: a read that failed stamped the bill, and its
      // action from September was still missing three months later.
      const seed = (number: number, refreshedHoursAgo: number) =>
        seedBill({
          billId: `house_bill-${number}-119`,
          billType: "house_bill",
          currentStatus: "pass_over_house",
          momentumTier: "DEAD",
          latestActionText: "Received in the Senate.",
          latestActionDate: new Date("2025-04-10"),
          lastActionRefreshAt: new Date(
            Date.now() - refreshedHoursAgo * HOUR_MS,
          ),
        });
      await seed(25, 5);
      const due = await seed(26, 7);
      serve("119/hr/26", [action("2025-04-10", "Received in the Senate.")]);

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(1);
      expect(
        await getTestPrisma().billAction.count({ where: { billId: due.id } }),
      ).toBe(1);
    });

    it("retries a past Congress's failed read monthly", async () => {
      const seed = (number: number, refreshedDaysAgo: number) =>
        seedBill({
          billId: `house_bill-${number}-114`,
          billType: "house_bill",
          congressNumber: 114,
          currentStatus: "introduced",
          momentumTier: "DEAD",
          latestActionText: "Became Public Law No: 114-140.",
          latestActionDate: new Date("2016-03-30"),
          lastActionRefreshAt: utcDay(refreshedDaysAgo),
        });
      await seed(1830, 20);
      const due = await seed(1831, 40);
      serve("114/hr/1831", [
        action(
          "2016-03-30",
          "Became Public Law No: 114-140.",
          "Library of Congress",
        ),
        action("2016-03-30", "Signed by President.", "Library of Congress"),
      ]);

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(1);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: due.id },
      });
      expect(after.currentStatus).toBe("enacted_signed");
    });

    it("leaves quiet introduced bills and settled ones alone", async () => {
      // Thousands of introduced bills have an old referral we never stored.
      await seedBill({
        billId: "house_bill-27-119",
        billType: "house_bill",
        currentStatus: "introduced",
        momentumTier: "DEAD",
        latestActionText: "Referred to the House Committee on the Judiciary.",
        latestActionDate: utcDay(200),
      });
      await seedBill({
        billId: "senate_resolution-28-119",
        billType: "senate_resolution",
        currentStatus: "passed_simpleres",
        momentumTier: "DEAD",
        latestActionText: "Message on Senate action sent to the House.",
        latestActionDate: utcDay(1),
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(0);
      expect(body.processed).toBe(0);
    });

    it("reads as many signed bills as a run has room for", async () => {
      // Dozens come at once in the last days of a Congress.
      for (let n = 500; n < 515; n++) {
        await seedBill({
          billId: `house_bill-${n}-119`,
          billType: "house_bill",
          currentStatus: "passed_bill",
          momentumTier: "ADVANCING",
          latestActionText: "Signed by President.",
          latestActionDate: utcDay(1),
        });
        serve(`119/hr/${n}`, [
          action(iso(utcDay(1)), "Signed by President.", "Library of Congress"),
        ]);
      }

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(15);
      expect(body.statusesReconciled).toBe(15);
    });

    it("reads bills that moved ahead of newer hearings and referrals", async () => {
      const introduced = (number: number) =>
        seedBill({
          billId: `house_bill-${number}-119`,
          billType: "house_bill",
          currentStatus: "introduced",
          momentumTier: "DEAD",
          latestActionText: "Subcommittee Hearings Held",
          latestActionDate: utcDay(1),
        });
      for (let n = 300; n < 310; n++) await introduced(n);
      const moved = await seedBill({
        billId: "house_bill-310-119",
        billType: "house_bill",
        currentStatus: "pass_over_house",
        momentumTier: "DEAD",
        latestActionText: "Received in the Senate.",
        latestActionDate: utcDay(3),
      });
      for (let n = 300; n <= 310; n++) {
        serve(`119/hr/${n}`, [
          action(iso(utcDay(3)), "Received in the Senate."),
        ]);
      }

      // Ten slots for eleven bills.
      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(10);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: moved.id },
      });
      expect(after.lastActionRefreshAt).not.toBeNull();
    });
  });

  describe("between full searches", () => {
    const DAY_MS = 24 * 3_600_000;

    it("still reads a recent vote and a recent action", async () => {
      setHour(13);
      const voted = await seedBill({
        billId: "house_bill-401-119",
        billType: "house_bill",
        currentStatus: "introduced",
        currentStatusDate: new Date("2025-01-03"),
        momentumTier: "DEAD",
      });
      const member = await seedRepresentative();
      await getTestPrisma().representativeVote.create({
        data: {
          representativeId: member.id,
          billId: voted.id,
          vote: "Yea",
          rollCallNumber: 401,
          chamber: "house",
          votedAt: new Date(Date.now() - DAY_MS),
          category: "passage",
        },
      });
      await seedBill({
        billId: "house_bill-402-119",
        billType: "house_bill",
        currentStatus: "pass_over_house",
        momentumTier: "DEAD",
        latestActionText: "Received in the Senate.",
        latestActionDate: new Date(Date.now() - 50 * DAY_MS),
      });

      const body = await (await invokeCron(GET)).json();
      expect(body.fullSearch).toBe(false);
      expect(body.priorityProcessed).toBe(1);
      expect(body.evidenceProcessed).toBe(1);
    });

    it("leaves old votes and old actions for the next full one", async () => {
      const voted = await seedBill({
        billId: "house_bill-403-119",
        billType: "house_bill",
        currentStatus: "introduced",
        currentStatusDate: new Date("2025-01-03"),
        momentumTier: "DEAD",
      });
      const member = await seedRepresentative();
      await getTestPrisma().representativeVote.create({
        data: {
          representativeId: member.id,
          billId: voted.id,
          vote: "Yea",
          rollCallNumber: 403,
          chamber: "house",
          votedAt: new Date(Date.now() - 30 * DAY_MS),
          category: "passage",
        },
      });
      await seedBill({
        billId: "house_bill-404-119",
        billType: "house_bill",
        currentStatus: "pass_over_house",
        momentumTier: "DEAD",
        latestActionText: "Received in the Senate.",
        latestActionDate: new Date(Date.now() - 90 * DAY_MS),
      });

      setHour(14);
      const between = await (await invokeCron(GET)).json();
      expect(between.processed).toBe(0);

      setHour(15);
      const full = await (await invokeCron(GET)).json();
      expect(full.fullSearch).toBe(true);
      expect(full.priorityProcessed).toBe(1);
      expect(full.evidenceProcessed).toBe(1);
    });
  });

  it("evidence pass treats the other chamber acting as passage of the bill's own chamber", async () => {
    // H.R. 29 (the House's Laken Riley Act) shape: passed the House, then
    // the Senate's referral became its latest action. "Read twice" has
    // no chamber word, but only the Senate reads a House bill twice.
    const prisma = getTestPrisma();
    const houseBill = await seedBill({
      billId: "house_bill-29-118",
      billType: "house_bill",
      congressNumber: 118,
      currentStatus: "introduced",
      momentumTier: "DEAD",
      latestActionText: "Read twice and referred to the Committee on Finance.",
      latestActionDate: new Date("2024-03-01"),
    });
    const senateBill = await seedBill({
      billId: "senate_bill-31-118",
      billType: "senate_bill",
      congressNumber: 118,
      currentStatus: "introduced",
      momentumTier: "DEAD",
      latestActionText:
        "Referred to the House Committee on Energy and Commerce.",
      latestActionDate: new Date("2024-03-05"),
    });

    server.use(
      http.get("https://api.congress.gov/v3/bill/118/hr/29/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2024-03-01",
              text: "Read twice and referred to the Committee on Finance.",
              type: "IntroReferral",
              sourceSystem: { name: "Senate" },
            },
            {
              actionDate: "2024-02-27",
              text: "Passed/agreed to in House: On passage Passed by the Yeas and Nays: 251 - 170.",
              type: "Floor",
              sourceSystem: { name: "Library of Congress" },
            },
          ],
        }),
      ),
      http.get("https://api.congress.gov/v3/bill/118/s/31/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2024-03-05",
              text: "Referred to the House Committee on Energy and Commerce.",
              type: "IntroReferral",
              sourceSystem: { name: "House floor actions" },
            },
            {
              actionDate: "2024-03-01",
              text: "Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.",
              type: "Floor",
              sourceSystem: { name: "Library of Congress" },
            },
          ],
        }),
      ),
    );

    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.evidenceProcessed).toBe(2);
    expect(body.statusesReconciled).toBe(2);

    const [h, sb] = await Promise.all([
      prisma.bill.findUnique({ where: { id: houseBill.id } }),
      prisma.bill.findUnique({ where: { id: senateBill.id } }),
    ]);
    expect(h?.currentStatus).toBe("pass_over_house");
    expect(sb?.currentStatus).toBe("pass_over_senate");
  });

  it("evidence pass takes a printed Senate hearing as a sign the House passed it", async () => {
    // H.R. 3684, the Infrastructure Act of 2021, shown as a dead bill.
    const law = await seedBill({
      billId: "house_bill-3684-117",
      billType: "house_bill",
      congressNumber: 117,
      currentStatus: "introduced",
      momentumTier: "DEAD",
      latestActionText:
        "Committee on Banking, Housing, and Urban Affairs. Hearings held. Hearings printed: S.Hrg. 117-741.",
      latestActionDate: new Date("2022-08-04"),
    });
    server.use(
      http.get("https://api.congress.gov/v3/bill/117/hr/3684/actions", () =>
        HttpResponse.json({
          actions: [
            action(
              "2021-11-15",
              "Became Public Law No: 117-58.",
              "Library of Congress",
            ),
            action("2021-11-15", "Signed by President.", "Library of Congress"),
          ],
        }),
      ),
    );

    const body = await (await invokeCron(GET)).json();
    expect(body.evidenceProcessed).toBe(1);
    const after = await getTestPrisma().bill.findUniqueOrThrow({
      where: { id: law.id },
    });
    expect(after.currentStatus).toBe("enacted_signed");
  });

  it.each([
    {
      // The American Health Care Act, which the House passed 217-213.
      billId: "house_bill-1628-115",
      latest: "Returned to the Calendar. Calendar No. 120.",
      passed:
        "Passed/agreed to in House: On passage Passed by recorded vote: 217 - 213 (Roll no. 256).",
      status: "pass_over_house",
    },
    {
      billId: "house_bill-1239-110",
      latest:
        "Committee on Energy and Natural Resources. Ordered to be reported without amendment favorably.",
      passed:
        "Passed/agreed to in House: On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote.",
      status: "pass_over_house",
    },
    {
      billId: "senate_bill-692-115",
      latest: "Referred to the Subcommittee on Environment.",
      passed:
        "Passed/agreed to in Senate: Passed Senate with an amendment by Unanimous Consent.",
      status: "pass_over_senate",
    },
  ])(
    "evidence pass knows the other chamber's wording: $billId",
    async ({ billId, latest, passed, status }) => {
      const [billType, number, congress] = billId.split("-");
      const bill = await seedBill({
        billId,
        billType,
        congressNumber: Number(congress),
        currentStatus: "introduced",
        momentumTier: "DEAD",
        latestActionText: latest,
        latestActionDate: new Date("2017-10-13"),
      });
      const code = billType === "house_bill" ? "hr" : "s";
      server.use(
        http.get(
          `https://api.congress.gov/v3/bill/${congress}/${code}/${number}/actions`,
          () =>
            HttpResponse.json({
              actions: [
                action("2017-10-13", latest),
                action("2017-05-04", passed, "Library of Congress"),
              ],
            }),
        ),
      );

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(1);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: bill.id },
      });
      expect(after.currentStatus).toBe(status);
    },
  );

  it.each([
    {
      billId: "house_resolution-539-119",
      latest:
        "On motion to table Agreed to by the Yeas and Nays: 215 - 207, 2 Present (Roll no. 223).",
      status: "fail_originating_house",
    },
    {
      billId: "house_resolution-598-119",
      latest:
        "Pursuant to the provisions of H. Res. 672, H. Res. 598 is laid on the table.",
      status: "fail_originating_house",
    },
    {
      billId: "senate_joint_resolution-89-119",
      latest:
        "Indefinitely postponed by Senate by Unanimous Consent. (consideration: CR S8395)",
      status: "fail_originating_senate",
    },
    {
      billId: "senate_bill-9-119",
      latest:
        "Cloture on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 51 - 45. Record Vote Number: 100. (CR S1455-1456)",
      status: "prov_kill_cloturefailed",
    },
    {
      billId: "house_resolution-1430-119",
      latest: "Laid on the table.",
      status: "fail_originating_house",
    },
    {
      billId: "house_resolution-1377-119",
      latest:
        "UNANIMOUS CONSENT REQUEST - Mr. Steil asked unanimous consent that H. Res. 1377 be laid on the table. Agreed to without objection.",
      before: "Laid on the table.",
      status: "fail_originating_house",
    },
  ])(
    "evidence pass reads a bill its own chamber turned down long ago: $billId",
    async ({ billId, latest, before, status }) => {
      const [billType, number] = billId.split("-");
      const bill = await seedBill({
        billId,
        billType,
        currentStatus: "introduced",
        momentumTier: "DEAD",
        latestActionText: latest,
        latestActionDate: new Date("2025-03-03"),
      });
      const code = {
        house_resolution: "hres",
        senate_joint_resolution: "sjres",
        senate_bill: "s",
      }[billType];
      const chamber = billType.startsWith("senate")
        ? "Senate"
        : "House floor actions";
      server.use(
        http.get(
          `https://api.congress.gov/v3/bill/119/${code}/${number}/actions`,
          () =>
            HttpResponse.json({
              actions: [latest, ...(before ? [before] : [])].map((text) =>
                action("2025-03-03", text, chamber),
              ),
            }),
        ),
      );

      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(1);
      const after = await getTestPrisma().bill.findUniqueOrThrow({
        where: { id: bill.id },
      });
      expect(after.currentStatus).toBe(status);
    },
  );

  it.each([
    {
      billId: "house_bill-2312-119",
      latest:
        "POSTPONED PROCEEDINGS - Pursuant to clause 1(c) of rule XIX, the Chair announced that further proceedings on H.R. 2312 is postponed.",
    },
    {
      billId: "senate_bill-4344-119",
      latest:
        "Cloture motion on the motion to proceed withdrawn by unanimous consent in Senate. (CR  S2249)",
    },
  ])(
    "evidence pass ignores a vote that was only put off: $billId",
    async ({ billId, latest }) => {
      await seedBill({
        billId,
        billType: billId.split("-")[0],
        currentStatus: "introduced",
        momentumTier: "DEAD",
        latestActionText: latest,
        latestActionDate: new Date("2026-01-13"),
      });
      const body = await (await invokeCron(GET)).json();
      expect(body.evidenceProcessed).toBe(0);
    },
  );

  it("evidence pass ignores a House committee letting go of a House bill", async () => {
    await seedBill({
      billId: "house_bill-33-118",
      billType: "house_bill",
      congressNumber: 118,
      currentStatus: "introduced",
      momentumTier: "DEAD",
      latestActionText: "Committee on Ways and Means discharged.",
      latestActionDate: new Date("2024-03-01"),
    });
    const body = await (await invokeCron(GET)).json();
    expect(body.evidenceProcessed).toBe(0);
  });

  it("evidence pass ignores a Senate bill's own 'read twice' introduction", async () => {
    await seedBill({
      billId: "senate_bill-32-118",
      billType: "senate_bill",
      congressNumber: 118,
      currentStatus: "introduced",
      momentumTier: "DEAD",
      latestActionText: "Read twice and referred to the Committee on Finance.",
      latestActionDate: new Date("2024-03-01"),
    });
    const res = await invokeCron(GET);
    const body = await res.json();
    expect(body.evidenceProcessed).toBe(0);
  });

  it("fails loudly (503) on congress.gov quota exhaustion and leaves the bill re-selectable", async () => {
    // A 429 used to be laundered into null actions, the bill got stamped
    // lastActionRefreshAt, and it dropped into a 6h cooldown over a transient
    // throttle. The run must now 503 and NOT stamp the bill.
    const bill = await seedBill({
      billId: "house_bill-42-119",
      billType: "house_bill",
      momentumTier: "ACTIVE",
    });

    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/42/actions",
        () =>
          new HttpResponse(null, {
            status: 429,
            headers: { "Retry-After": "3600" },
          }),
      ),
    );

    const res = await invokeCron(GET);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe("congress_quota_exhausted");

    const after = await getTestPrisma().bill.findUnique({
      where: { id: bill.id },
    });
    expect(after?.lastActionRefreshAt).toBeNull();
  });

  describe("reading several bills at once", () => {
    const ANY_ACTIONS_URL =
      "https://api.congress.gov/v3/bill/119/hr/:number/actions";

    async function seedLiveBills(count: number) {
      for (let n = 0; n < count; n++) {
        await seedBill({
          billId: `house_bill-${500 + n}-119`,
          billType: "house_bill",
          momentumTier: "ACTIVE",
        });
      }
    }

    it("reads a whole run's bills at once", async () => {
      await seedLiveBills(30);
      let open = 0;
      let peak = 0;
      server.use(
        http.get(ANY_ACTIONS_URL, async () => {
          peak = Math.max(peak, ++open);
          await delay(30);
          open--;
          return HttpResponse.json({ actions: [INTRODUCED] });
        }),
      );

      const body = await (await invokeCron(GET)).json();
      expect(body.processed).toBe(24);
      expect(body.timedOut).toBe(false);
      expect(peak).toBe(24);
      expect(await getTestPrisma().billAction.count()).toBe(24);
    });

    it("starts no more bills once its time is up", async () => {
      await seedLiveBills(30);
      server.use(
        http.get(ANY_ACTIONS_URL, async () => {
          await delay(30);
          vi.setSystemTime(Date.now() + 60_000);
          return HttpResponse.json({ actions: [INTRODUCED] });
        }),
      );

      const body = await (
        await invokeCron(GET, { search: { limit: 30 } })
      ).json();
      expect(body.timedOut).toBe(true);
      // The twenty-four under way when time ran out still finish.
      expect(body.processed).toBe(24);
      expect(
        await getTestPrisma().bill.count({
          where: { lastActionRefreshAt: null },
        }),
      ).toBe(6);
    });

    it("starts no more bills once Congress.gov's quota is spent", async () => {
      await seedLiveBills(30);
      let calls = 0;
      server.use(
        http.get(ANY_ACTIONS_URL, () => {
          calls++;
          return new HttpResponse(null, {
            status: 429,
            headers: { "Retry-After": "3600" },
          });
        }),
      );

      const res = await invokeCron(GET, { search: { limit: 30 } });
      expect(res.status).toBe(503);
      expect(calls).toBeLessThanOrEqual(24);
      expect(
        await getTestPrisma().bill.count({
          where: { lastActionRefreshAt: null },
        }),
      ).toBe(30);
    });

    it("waits longer for a bill with news or pages of actions", async () => {
      const db = getTestPrisma();
      // Timers too, so the test can skip ahead. They still keep time.
      vi.useFakeTimers({
        now: Date.now(),
        toFake: ["Date", "setTimeout", "clearTimeout"],
        shouldAdvanceTime: true,
      });
      const DAY_MS = 24 * 3_600_000;
      const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
      const due = (number: number, lastActionRefreshAt?: Date) =>
        seedBill({
          billId: `house_bill-${number}-119`,
          billType: "house_bill",
          momentumTier: "ACTIVE",
          lastActionRefreshAt,
        });
      const quick = await due(601, daysAgo(10));
      const slow = await due(602, daysAgo(10));
      const neverRead = await due(603);
      const readToday = await due(604, daysAgo(0.5));
      const moved = await seedBill({
        billId: "house_bill-605-119",
        billType: "house_bill",
        currentStatus: "pass_over_house",
        momentumTier: "DEAD",
        latestActionText: RECEIVED.text,
        latestActionDate: new Date(RECEIVED.actionDate),
      });
      const voted = await seedPassedButStale();
      const long = await due(606, daysAgo(10));
      await db.billAction.createMany({
        data: Array.from({ length: 201 }, (_, i) => ({
          billId: long.id,
          actionDate: new Date("2026-06-11"),
          text: `Amendment ${i} offered.`,
        })),
      });

      // Congress.gov answers each one when the test says so.
      const answer: Record<string, () => void> = {};
      server.use(
        http.get(ANY_ACTIONS_URL, async ({ params }) => {
          await new Promise<void>((resolve) => {
            answer[String(params.number)] = resolve;
          });
          return HttpResponse.json({ actions: [RECEIVED, INTRODUCED] });
        }),
      );
      const run = invokeCron(GET);
      await vi.waitFor(() => expect(Object.keys(answer)).toHaveLength(7), {
        timeout: 10_000,
      });
      const askedAt = Date.now();
      answer[601]();
      await vi.advanceTimersByTimeAsync(30_000);
      for (const number of [185, 605, 606]) answer[number]();
      const body = await (await run).json();
      expect(body).toMatchObject({ processed: 4, unanswered: 3 });
      expect(Date.now() - askedAt).toBeLessThan(40_000);

      // Too late to count.
      for (const number of [602, 603, 604]) answer[number]();
      const after = async (bill: { id: number }) =>
        db.bill.findUniqueOrThrow({
          where: { id: bill.id },
          select: {
            lastActionRefreshAt: true,
            _count: { select: { actions: true } },
          },
        });
      for (const [bill, actions] of [
        [quick, 2],
        [moved, 2],
        [voted, 2],
        [long, 203],
      ] as const) {
        const read = await after(bill);
        expect(read._count.actions).toBe(actions);
        expect(+read.lastActionRefreshAt!).toBeGreaterThanOrEqual(askedAt);
      }
      // A day further back in the queue, which is still ahead of most bills.
      expect(await after(slow)).toEqual({
        lastActionRefreshAt: new Date(+slow.lastActionRefreshAt! + DAY_MS),
        _count: { actions: 0 },
      });
      const next = await after(neverRead);
      expect(+next.lastActionRefreshAt!).toBeGreaterThan(+daysAgo(30));
      expect(+next.lastActionRefreshAt!).toBeLessThan(+daysAgo(28));
      // Never past now, or it would wait longer than the others.
      const today = await after(readToday);
      expect(+today.lastActionRefreshAt!).toBeGreaterThanOrEqual(askedAt);
      expect(+today.lastActionRefreshAt!).toBeLessThanOrEqual(Date.now());
    });
  });

  it("heals a bill whose passage vote is linked but whose status is stale", async () => {
    const bill = await seedPassedButStale();
    serveActions([RECEIVED, PASSED, INTRODUCED]);

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);

    const after = await getTestPrisma().bill.findUniqueOrThrow({
      where: { id: bill.id },
    });
    expect(after.currentStatus).toBe("pass_over_house");
    expect(after.lastActionRefreshAt).not.toBeNull();
    // A status change clears the watermark so compute-momentum re-tiers it first.
    expect(after.momentumComputedAt).toBeNull();
    expect(
      await getTestPrisma().billAction.count({ where: { billId: bill.id } }),
    ).toBe(3);
  });

  it("adds only the actions it doesn't already have", async () => {
    const bill = await seedPassedButStale();
    const db = getTestPrisma();
    // Picked by the routine pass: the vote is in the actions stored below.
    await db.bill.update({
      where: { id: bill.id },
      data: { momentumTier: "ACTIVE" },
    });
    await db.billAction.createMany({
      data: [INTRODUCED, PASSED].map((a) => ({
        billId: bill.id,
        actionDate: new Date(a.actionDate),
        chamber: "House",
        text: a.text,
        actionType: "Floor",
      })),
    });
    const before = await db.billAction.findMany({
      where: { billId: bill.id },
      select: { id: true },
    });
    // Congress.gov sometimes lists the same action twice.
    serveActions([RECEIVED, RECEIVED, PASSED, INTRODUCED]);

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);

    const rows = await db.billAction.findMany({
      where: { billId: bill.id },
      orderBy: { actionDate: "asc" },
    });
    expect(rows.map((r) => r.text)).toEqual([
      INTRODUCED.text,
      PASSED.text,
      RECEIVED.text,
    ]);
    // The stored rows are the same rows, untouched.
    expect(rows.slice(0, 2).map((r) => r.id)).toEqual(before.map((b) => b.id));
    expect(rows[2].chamber).toBe("Senate");
  });
});
