import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { delay, http, HttpResponse } from "msw";
import { GET } from "@/app/api/cron/backfill-bill-actions/route";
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

/** Set the clock to today at `hour` UTC. Only Date is faked: the database
 *  client and MSW need real timers. */
function setHour(hour: number) {
  const now = new Date();
  now.setUTCHours(hour, 0, 20, 0);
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

  it("priority pass picks bills with vote-after-status mismatch even if mis-tiered", async () => {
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
    // Seed a representative + a passage vote DATED AFTER the bill's
    // currentStatusDate — the priority filter looks for exactly this
    // shape.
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

  it("priority pass ignores bills whose vote dates predate currentStatusDate", async () => {
    // Bill is "reported" on 2026-05-01, vote is from 2026-04-15.
    // Vote is OLDER than the status, so reconcile already happened
    // (or the bill was always at reported); not a staleness signal.
    // Priority filter must not pick this up.
    const prisma = getTestPrisma();
    const bill = await seedBill({
      billId: "house_bill-9002-119",
      billType: "house_bill",
      currentStatus: "reported",
      currentStatusDate: new Date("2026-05-01"),
      momentumTier: "ACTIVE",
    });
    const rep = await prisma.representative.create({
      data: {
        bioguideId: "P000002",
        firstName: "Older",
        lastName: "Rep",
        state: "NY",
        district: "1",
        party: "Republican",
        chamber: "representative",
        slug: "older-rep-ny",
      },
    });
    await prisma.representativeVote.create({
      data: {
        billId: bill.id,
        representativeId: rep.id,
        vote: "Yea",
        chamber: "House",
        category: "passage",
        rollCallNumber: 99,
        votedAt: new Date("2026-04-15"),
      },
    });
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/9002/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-05-01",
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
    // Routine pass picks it up (tier ACTIVE, never refreshed), but
    // it should not be counted in the priority pass.
    expect(body.priorityProcessed).toBe(0);
    expect(body.processed).toBe(1);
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

    it("has three requests open at most, and reads every bill", async () => {
      await seedLiveBills(8);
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
      expect(body.processed).toBe(8);
      expect(body.timedOut).toBe(false);
      expect(peak).toBe(3);
      expect(await getTestPrisma().billAction.count()).toBe(8);
    });

    it("starts no more bills once its time is up", async () => {
      await seedLiveBills(8);
      server.use(
        http.get(ANY_ACTIONS_URL, async () => {
          await delay(30);
          vi.setSystemTime(Date.now() + 60_000);
          return HttpResponse.json({ actions: [INTRODUCED] });
        }),
      );

      const body = await (await invokeCron(GET)).json();
      expect(body.timedOut).toBe(true);
      // The three under way when time ran out still finish.
      expect(body.processed).toBe(3);
      expect(
        await getTestPrisma().bill.count({
          where: { lastActionRefreshAt: null },
        }),
      ).toBe(5);
    });

    it("starts no more bills once Congress.gov's quota is spent", async () => {
      await seedLiveBills(8);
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

      const res = await invokeCron(GET);
      expect(res.status).toBe(503);
      expect(calls).toBeLessThanOrEqual(3);
      expect(
        await getTestPrisma().bill.count({
          where: { lastActionRefreshAt: null },
        }),
      ).toBe(8);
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
