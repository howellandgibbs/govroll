import { existsSync, readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  CRON_JOBS,
  TICK_ROW,
  currentSlot,
  dueJobs,
  monthStart,
  type CronJobSpec,
} from "./cron-schedule";

const at = (iso: string) => new Date(iso);
const hourly: CronJobSpec = { name: "hourly", everyMinutes: 60 };

describe("currentSlot", () => {
  it("floors to the top of the hour for an hourly job", () => {
    expect(currentSlot(at("2026-12-02T15:37:12Z"), hourly)).toEqual(
      at("2026-12-02T15:00:00Z"),
    );
  });

  it("is the slot itself at the exact boundary", () => {
    expect(currentSlot(at("2026-12-02T15:00:00Z"), hourly)).toEqual(
      at("2026-12-02T15:00:00Z"),
    );
  });

  it("aligns multi-hour periods to UTC midnight", () => {
    const every3h = { name: "x", everyMinutes: 180 };
    expect(currentSlot(at("2026-12-02T05:59:00Z"), every3h)).toEqual(
      at("2026-12-02T03:00:00Z"),
    );
  });

  it("applies the offset within the period", () => {
    const daily0300 = { name: "x", everyMinutes: 1440, offsetMinutes: 180 };
    expect(currentSlot(at("2026-12-02T02:59:00Z"), daily0300)).toEqual(
      at("2026-12-01T03:00:00Z"),
    );
    expect(currentSlot(at("2026-12-02T03:00:00Z"), daily0300)).toEqual(
      at("2026-12-02T03:00:00Z"),
    );
  });
});

describe("dueJobs", () => {
  const now = at("2026-12-02T15:02:00Z");

  it("treats a job with no row as due", () => {
    expect(dueJobs(now, [hourly], []).map((d) => d.spec.name)).toEqual([
      "hourly",
    ]);
  });

  it("returns the current slot to claim", () => {
    expect(dueJobs(now, [hourly], [])[0].slot).toEqual(
      at("2026-12-02T15:00:00Z"),
    );
  });

  it("skips a job that already ran for this slot", () => {
    const states = [
      {
        name: "hourly",
        lastSlotAt: at("2026-12-02T15:00:00Z"),
        leaseUntil: null,
      },
    ];
    expect(dueJobs(now, [hourly], states)).toEqual([]);
  });

  it("runs a missed slot once, however many were missed", () => {
    const states = [
      {
        name: "hourly",
        lastSlotAt: at("2026-12-02T09:00:00Z"),
        leaseUntil: null,
      },
    ];
    const due = dueJobs(now, [hourly], states);
    expect(due).toHaveLength(1);
    expect(due[0].slot).toEqual(at("2026-12-02T15:00:00Z"));
  });

  it("waits while an earlier run still holds the lease", () => {
    const states = [
      {
        name: "hourly",
        lastSlotAt: at("2026-12-02T14:00:00Z"),
        leaseUntil: at("2026-12-02T15:04:00Z"),
      },
    ];
    expect(dueJobs(now, [hourly], states)).toEqual([]);
    expect(dueJobs(at("2026-12-02T15:05:00Z"), [hourly], states)).toHaveLength(
      1,
    );
  });
});

describe("monthStart", () => {
  it("is midnight UTC on the first", () => {
    expect(monthStart(at("2026-12-31T23:59:59Z"))).toEqual(
      at("2026-12-01T00:00:00Z"),
    );
  });
});

describe("CRON_JOBS", () => {
  const names = CRON_JOBS.map((j) => j.name);

  it("has unique names, none of them the tick's own row", () => {
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain(TICK_ROW);
  });

  it("lists every dependency before the job that waits on it", () => {
    CRON_JOBS.forEach((job, i) => {
      for (const dep of job.after ?? []) {
        const at = names.indexOf(dep);
        expect(at, `${job.name} waits on unknown job ${dep}`).toBeGreaterThan(
          -1,
        );
        expect(at, `${dep} must come before ${job.name}`).toBeLessThan(i);
      }
    });
  });

  it("runs the status chain in order in the same hourly slot", () => {
    const byName = new Map(CRON_JOBS.map((j) => [j.name, j]));
    const chain = [
      "fetch-votes",
      "backfill-bill-actions",
      "compute-momentum",
      "ingest-health",
    ];
    for (const name of chain) {
      expect(byName.get(name)?.everyMinutes).toBe(60);
      expect(byName.get(name)?.offsetMinutes ?? 0).toBe(0);
    }
    for (let i = 1; i < chain.length; i++) {
      expect(byName.get(chain[i])?.after).toContain(chain[i - 1]);
    }
  });

  it("updates the list of members whenever it reads votes", () => {
    // On Jan 4 2025 an hour's votes seated 56 new members of the House, and
    // the people they replaced stayed until the roster job's next run.
    const slots = ["fetch-votes", "fetch-representatives"].map((name) =>
      currentSlot(
        at("2027-01-04T04:02:00Z"),
        CRON_JOBS.find((j) => j.name === name)!,
      ),
    );
    expect(slots).toEqual([
      at("2027-01-04T04:00:00Z"),
      at("2027-01-04T04:00:00Z"),
    ]);
  });

  it("has a route and a tick handler for every job", () => {
    const handlers = readFileSync(
      path.join(process.cwd(), "src/app/api/cron/tick/handlers.ts"),
      "utf8",
    );
    for (const name of names) {
      expect(
        existsSync(
          path.join(process.cwd(), "src/app/api/cron", name, "route.ts"),
        ),
        `no route for ${name}`,
      ).toBe(true);
      expect(handlers, `no tick handler for ${name}`).toContain(`"${name}": `);
      expect(handlers).toContain(`from "../${name}/route"`);
    }
  });

  it("can be run by hand from the ingest workflow", () => {
    const workflow = readFileSync(
      path.join(process.cwd(), ".github/workflows/ingest.yml"),
      "utf8",
    );
    for (const name of ["tick", ...names]) {
      expect(workflow, `${name} missing from workflow_dispatch`).toMatch(
        new RegExp(`^\\s+- ${name}$`, "m"),
      );
    }
  });
});
