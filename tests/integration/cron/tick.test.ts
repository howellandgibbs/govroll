import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/cron/tick/route";
import { runTick, type CronHandler } from "@/lib/cron-tick";
import type { CronJobSpec } from "@/lib/cron-schedule";
import { getTestPrisma } from "../db";
import { invokeCron } from "../invoke";

const SECRET = "tick-test-secret";
const ORIGIN = "http://localhost";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = (iso: string) => () => new Date(iso);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Stand-in handlers that log when each one starts and finishes. */
function recorder(delays: Record<string, number> = {}) {
  const events: string[] = [];
  const requests: Request[] = [];
  const make =
    (name: string): CronHandler =>
    async (req) => {
      requests.push(req);
      events.push(`start ${name}`);
      await sleep(delays[name] ?? 5);
      events.push(`end ${name}`);
      return json({ ok: true, name });
    };
  return { events, requests, make };
}

function tick(
  specs: CronJobSpec[],
  handlers: Record<string, CronHandler>,
  clock: () => Date,
  extra: Partial<Parameters<typeof runTick>[0]> = {},
) {
  return runTick({
    db: getTestPrisma(),
    handlers,
    secret: SECRET,
    origin: ORIGIN,
    specs,
    clock,
    ...extra,
  });
}

describe("GET /api/cron/tick", () => {
  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("lists due jobs without claiming them on a dry run", async () => {
    const res = await invokeCron(GET, { search: { dryRun: 1 } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.due).toContain("fetch-votes");
    expect(body.ran).toEqual([]);
    expect(await getTestPrisma().cronJob.count()).toBe(0);
  });
});

describe("runTick", () => {
  const chain: CronJobSpec[] = [
    { name: "a", everyMinutes: 60 },
    { name: "b", everyMinutes: 60, after: ["a"] },
    { name: "c", everyMinutes: 60, search: { limit: "300" } },
  ];

  it("runs every due job, dependencies first, the rest side by side", async () => {
    const r = recorder({ a: 40, b: 5, c: 20 });
    const result = await tick(
      chain,
      { a: r.make("a"), b: r.make("b"), c: r.make("c") },
      at("2026-12-02T15:00:30Z"),
    );

    expect(result.ran.map((j) => [j.name, j.status])).toEqual([
      ["a", "ok"],
      ["b", "ok"],
      ["c", "ok"],
    ]);
    // c doesn't wait on anyone; b waits for a.
    expect(r.events.indexOf("start c")).toBeLessThan(r.events.indexOf("end a"));
    expect(r.events.indexOf("start b")).toBeGreaterThan(
      r.events.indexOf("end a"),
    );
  });

  it("hands each route its auth header and query string", async () => {
    const r = recorder();
    await tick(
      chain,
      { a: r.make("a"), b: r.make("b"), c: r.make("c") },
      at("2026-12-02T15:00:30Z"),
    );

    const c = r.requests.find((req) => req.url.includes("/api/cron/c"))!;
    expect(c.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(new URL(c.url).searchParams.get("limit")).toBe("300");
  });

  it("records each run and the tick's own heartbeat", async () => {
    const r = recorder();
    await tick(
      chain,
      { a: r.make("a"), b: r.make("b"), c: r.make("c") },
      at("2026-12-02T15:00:30Z"),
    );

    const rows = await getTestPrisma().cronJob.findMany({
      orderBy: { name: "asc" },
    });
    expect(rows.map((row) => row.name)).toEqual(["a", "b", "c", "tick"]);
    const a = rows[0];
    expect(a.lastSlotAt).toEqual(new Date("2026-12-02T15:00:00Z"));
    expect(a.lastStatus).toBe("ok");
    expect(a.lastHttpStatus).toBe(200);
    expect(a.lastSuccessAt).not.toBeNull();
    expect(a.leaseUntil).toBeNull();
    expect(a.lastResponse).toContain('"name":"a"');
    expect(a.periodStart).toEqual(new Date("2026-12-01T00:00:00Z"));
    expect(a.periodBusySeconds).toBeGreaterThan(0);
    const heartbeat = rows[3];
    expect(heartbeat.lastStartedAt).toEqual(new Date("2026-12-02T15:00:30Z"));
    expect(heartbeat.lastResponse).toContain("a ok");
  });

  it("runs nothing again within the same slot, and again in the next", async () => {
    const r = recorder();
    const handlers = { a: r.make("a"), b: r.make("b"), c: r.make("c") };
    await tick(chain, handlers, at("2026-12-02T15:00:30Z"));
    const again = await tick(chain, handlers, at("2026-12-02T15:05:30Z"));
    expect(again.ran).toEqual([]);

    const next = await tick(chain, handlers, at("2026-12-02T16:00:10Z"));
    expect(next.ran.map((j) => j.name)).toEqual(["a", "b", "c"]);
  });

  it("never runs a job twice when two ticks overlap", async () => {
    const r = recorder({ a: 30 });
    const handlers = { a: r.make("a") };
    const [first, second] = await Promise.all([
      tick([chain[0]], handlers, at("2026-12-02T15:00:30Z")),
      tick([chain[0]], handlers, at("2026-12-02T15:00:30Z")),
    ]);
    expect(r.events.filter((e) => e === "start a")).toHaveLength(1);
    expect([...first.contended, ...second.contended]).toEqual(["a"]);
  });

  it("records a failing job and releases it", async () => {
    await tick(
      [chain[0]],
      { a: async () => json({ ok: false, error: "boom" }, 500) },
      at("2026-12-02T15:00:30Z"),
    );
    const a = await getTestPrisma().cronJob.findUniqueOrThrow({
      where: { name: "a" },
    });
    expect(a.lastStatus).toBe("error");
    expect(a.lastHttpStatus).toBe(500);
    expect(a.consecutiveFailures).toBe(1);
    expect(a.lastSuccessAt).toBeNull();
    expect(a.leaseUntil).toBeNull();
  });

  it("reports a job that throws instead of answering", async () => {
    const crashes: string[] = [];
    await tick(
      [chain[0]],
      {
        a: async () => {
          throw new Error("kaboom");
        },
      },
      at("2026-12-02T15:00:30Z"),
      { onCrash: (name) => void crashes.push(name) },
    );
    expect(crashes).toEqual(["a"]);
    const a = await getTestPrisma().cronJob.findUniqueOrThrow({
      where: { name: "a" },
    });
    expect(a.lastStatus).toBe("error");
    expect(a.lastResponse).toContain("kaboom");
  });

  it("answers at its deadline and keeps a still-running job leased", async () => {
    const slow: CronHandler = async () => {
      await sleep(300);
      return json({ ok: true });
    };
    const result = await tick(
      [chain[0]],
      { a: slow },
      at("2026-12-02T15:00:30Z"),
      {
        deadlineMs: 50,
      },
    );
    expect(result.ran[0].status).toBe("timeout");

    const a = await getTestPrisma().cronJob.findUniqueOrThrow({
      where: { name: "a" },
    });
    expect(a.lastStatus).toBe("timeout");
    expect(a.leaseUntil).toEqual(new Date("2026-12-02T15:06:30Z"));

    // The next slot arrives while the lease still holds: not started again.
    const blocked = await tick(
      [{ name: "a", everyMinutes: 5 }],
      { a: slow },
      at("2026-12-02T15:05:00Z"),
    );
    expect(blocked.ran).toEqual([]);
    await sleep(300); // let the straggler finish before the DB is reset
  });

  it("flags a scheduled job with no handler", async () => {
    const crashes: string[] = [];
    const result = await tick([chain[0]], {}, at("2026-12-02T15:00:30Z"), {
      onCrash: (name) => void crashes.push(name),
    });
    expect(result.ran[0].status).toBe("error");
    expect(result.ran[0].response).toContain("no handler");
    expect(crashes).toEqual(["a"]);
  });
});
