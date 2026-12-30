import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/cron/compute-momentum/route";
import { getTestPrisma } from "../db";
import { seedBill } from "../fixtures";
import { invokeCron } from "../invoke";

describe("GET /api/cron/compute-momentum", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("returns ok=0 when nothing to compute", async () => {
    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.result.ok).toBe(0);
  });

  it("writes momentumTier/score on uncomputed bills", async () => {
    const b1 = await seedBill({
      currentStatus: "introduced",
      currentStatusDate: new Date("2026-04-01"),
      introducedDate: new Date("2026-04-01"),
    });
    const b2 = await seedBill({
      currentStatus: "prov_kill:veto",
      currentStatusDate: new Date("2025-03-01"),
      introducedDate: new Date("2025-01-01"),
    });

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.ok).toBe(2);

    const rows = await getTestPrisma().bill.findMany({
      where: { id: { in: [b1.id, b2.id] } },
      select: { id: true, momentumTier: true, momentumComputedAt: true },
    });
    for (const row of rows) {
      expect(row.momentumTier).not.toBeNull();
      expect(row.momentumComputedAt).not.toBeNull();
    }
  });

  it("respects full=1 to recompute already-scored bills", async () => {
    const original = new Date("2020-01-01");
    await seedBill({
      currentStatus: "introduced",
      momentumTier: "ACTIVE",
      momentumScore: 10,
    });
    // Force momentumComputedAt to something fresh enough to be excluded by the
    // incremental selector.
    await getTestPrisma().bill.updateMany({
      data: { momentumComputedAt: new Date() },
    });

    const incremental = await invokeCron(GET, { search: { limit: "5" } });
    expect(
      ((await incremental.json()) as { result: { ok: number } }).result.ok,
    ).toBe(0);

    const full = await invokeCron(GET, { search: { limit: "5", full: "1" } });
    const body = (await full.json()) as { result: { ok: number } };
    expect(body.result.ok).toBe(1);

    // Sanity: computedAt was bumped (sanity against `original`).
    const row = await getTestPrisma().bill.findFirst();
    expect(row?.momentumComputedAt?.getTime()).toBeGreaterThan(
      original.getTime(),
    );
  });

  it("closes a Congress's unfinished bills on the first run after it ends", async () => {
    const db = getTestPrisma();
    const bill = (currentStatus: string, momentumTier: string, n: number) =>
      seedBill({
        billId: `house_bill-${n}-119`,
        billType: "house_bill",
        currentStatus,
        currentStatusDate: new Date("2026-12-10"),
        latestActionDate: new Date("2026-12-10"),
        momentumTier,
        momentumScore: 30,
      });
    const bills = {
      introduced: await bill("introduced", "ACTIVE", 1),
      passedHouse: await bill("pass_over_house", "ADVANCING", 2),
      blocked: await bill("prov_kill_cloturefailed", "STALLED", 3),
      vetoed: await bill("prov_kill_veto", "DORMANT", 4),
      withPresident: await bill("passed_bill", "ADVANCING", 5),
      law: await bill("enacted_signed", "ENACTED", 6),
      adopted: await bill("passed_simpleres", "ENACTED", 7),
      tabled: await bill("fail_originating_house", "STALLED", 8),
    };
    const next = await seedBill({
      billId: "house_bill-1-120",
      billType: "house_bill",
      congressNumber: 120,
      momentumTier: "ACTIVE",
      momentumScore: 30,
    });
    await db.bill.updateMany({
      data: { momentumComputedAt: new Date("2027-01-03T16:30:00Z") },
    });
    const run = async (now: string) => {
      vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });
      // Too few for the routine pass to get to them.
      const res = await invokeCron(GET, { search: { limit: "1" } });
      return (await res.json()).result;
    };
    const tiers = async () => {
      const rows = await db.bill.findMany({
        select: { id: true, momentumTier: true, deathReason: true },
      });
      const byId = new Map(rows.map((r) => [r.id, r]));
      return Object.fromEntries(
        Object.entries({ ...bills, next }).map(([name, b]) => [
          name,
          [byId.get(b.id)?.momentumTier, byId.get(b.id)?.deathReason],
        ]),
      );
    };

    expect((await run("2027-01-03T16:45:00Z")).closed).toBe(0);
    expect((await run("2027-01-03T17:05:00Z")).closed).toBe(5);
    const after = await tiers();
    expect(after).toMatchObject({
      introduced: ["DEAD", "CONGRESS_ENDED"],
      passedHouse: ["DEAD", "CONGRESS_ENDED"],
      blocked: ["DEAD", "CONGRESS_ENDED"],
      vetoed: ["DEAD", "VETOED"],
      withPresident: ["ADVANCING", null],
      law: ["ENACTED", null],
      adopted: ["ENACTED", null],
      tabled: ["DEAD", null],
      next: ["ACTIVE", null],
    });
    // Nothing left to close.
    expect((await run("2027-01-03T18:05:00Z")).closed).toBe(0);
    // The last of them, once the President's time is up.
    expect((await run("2027-02-10T18:05:00Z")).closed).toBe(1);
  });
});
