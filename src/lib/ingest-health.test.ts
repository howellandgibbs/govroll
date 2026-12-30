import { describe, expect, it } from "vitest";
import { CRON_JOBS } from "./cron-schedule";
import {
  BACKFILL_STALE_HOURS,
  CRON_BUSY_BUDGET_SECONDS,
  CURSOR_STALE_HOURS,
  evaluateBillContentLag,
  evaluateBillStatusLag,
  evaluateCronBudget,
  evaluateCronJobs,
  evaluateIngestHealth,
  evaluateMissingBills,
  evaluateScheduler,
  evaluateRollCalls,
  evaluateUnreadActions,
  jobStaleLimitHours,
  MISSING_BILLS_LIMIT_HOURS,
  rollCallPassed,
  rollCallNumberIn,
  type BillContentSignal,
  type CronJobSignal,
  type PassageVoteSignal,
  type UnreadActionSignal,
} from "./ingest-health";

const NOW = new Date("2026-06-16T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describe("stale limits", () => {
  // GitHub Actions starts scheduled runs late or not at all: in Oct 2026 every
  // cron ran about every 5h, with gaps of up to 8.8h. A limit inside that
  // spread pages on a normal day, as the 6h backfill limit did on Oct 27.
  it("clear GitHub's worst observed gap between runs", () => {
    const limits = [...Object.values(CURSOR_STALE_HOURS), BACKFILL_STALE_HOURS];
    for (const hours of limits) expect(hours).toBeGreaterThan(9);
  });

  // A Congress.gov outage can leave several runs in a row with nothing
  // refreshed, so slowing the job has to raise the limit with it.
  it("give refresh-bill-metadata six runs to make progress", () => {
    const job = CRON_JOBS.find((j) => j.name === "refresh-bill-metadata")!;
    expect(BACKFILL_STALE_HOURS).toBeGreaterThanOrEqual(
      (6 * job.everyMinutes) / 60,
    );
  });
});

describe("evaluateIngestHealth", () => {
  it("reports no breaches when everything is fresh", () => {
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [
        { key: "fetch-bills", updatedAt: hoursAgo(2), maxStaleHours: 12 },
        {
          key: "fetch-votes-house",
          updatedAt: hoursAgo(0.5),
          maxStaleHours: 8,
        },
      ],
      backfills: [
        {
          name: "refresh-bill-metadata",
          backlog: 200,
          lastProgressAt: hoursAgo(1),
          maxStaleHours: 6,
        },
      ],
    });
    expect(breaches).toEqual([]);
  });

  it("flags a cursor that hasn't advanced past its limit", () => {
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [
        { key: "fetch-bills", updatedAt: hoursAgo(15), maxStaleHours: 12 },
      ],
      backfills: [],
    });
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("fetch-bills");
    expect(breaches[0].detail).toContain("15.0h");
    expect(breaches[0].detail).toContain("limit 12h");
  });

  it("does NOT flag a cursor exactly at the boundary", () => {
    // Weekend-proof: lag just under the limit (e.g. a single missed cycle plus
    // GitHub delay) must stay quiet so a quiet Congress never pages us.
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [
        { key: "fetch-bills", updatedAt: hoursAgo(11.9), maxStaleHours: 12 },
      ],
      backfills: [],
    });
    expect(breaches).toEqual([]);
  });

  it("flags a missing cursor row as never-run", () => {
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [
        { key: "fetch-votes-house", updatedAt: null, maxStaleHours: 8 },
      ],
      backfills: [],
    });
    expect(breaches).toHaveLength(1);
    expect(breaches[0].detail).toContain("never completed a run");
  });

  it("flags a backfill that has work but stopped advancing (silent stall)", () => {
    // The #139 class: green runs, zero progress, backlog persists.
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [],
      backfills: [
        {
          name: "refresh-bill-metadata",
          backlog: 2500,
          lastProgressAt: hoursAgo(9),
          maxStaleHours: 6,
        },
      ],
    });
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("refresh-bill-metadata");
    expect(breaches[0].detail).toContain("2500 bills queued");
    expect(breaches[0].detail).toContain("not advancing");
  });

  it("does NOT flag a stale backfill when the queue is empty (caught up)", () => {
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [],
      backfills: [
        {
          name: "refresh-bill-metadata",
          backlog: 0,
          lastProgressAt: hoursAgo(48),
          maxStaleHours: 6,
        },
      ],
    });
    expect(breaches).toEqual([]);
  });

  it("flags a backfill with a backlog that has never recorded progress", () => {
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [],
      backfills: [
        {
          name: "refresh-bill-metadata",
          backlog: 50,
          lastProgressAt: null,
          maxStaleHours: 6,
        },
      ],
    });
    expect(breaches).toHaveLength(1);
    expect(breaches[0].detail).toContain("never recorded progress");
  });

  it("collects breaches across multiple pipelines at once", () => {
    const breaches = evaluateIngestHealth({
      now: NOW,
      cursors: [
        { key: "fetch-bills", updatedAt: hoursAgo(20), maxStaleHours: 12 },
        { key: "fetch-votes-house", updatedAt: hoursAgo(1), maxStaleHours: 8 },
      ],
      backfills: [
        {
          name: "refresh-bill-metadata",
          backlog: 100,
          lastProgressAt: hoursAgo(7),
          maxStaleHours: 6,
        },
      ],
    });
    expect(breaches.map((b) => b.pipeline)).toEqual([
      "fetch-bills",
      "refresh-bill-metadata",
    ]);
  });
});

describe("rollCallNumberIn", () => {
  it("reads the vote number from a Senate roll-call action", () => {
    expect(
      rollCallNumberIn(
        "Cloture on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 53 - 46. Record Vote Number: 253. (CR S5199)",
        "senate",
      ),
    ).toBe(253);
    expect(
      rollCallNumberIn(
        "Passed Senate with an amendment by Yea-Nay Vote. 68 - 30. Record Vote Number: 12.",
        "senate",
      ),
    ).toBe(12);
  });

  it("reads the vote number from a House roll-call action", () => {
    expect(
      rollCallNumberIn(
        "On passage Passed by the Yeas and Nays: 220 - 210 (Roll no. 456).",
        "house",
      ),
    ).toBe(456);
    // H.R. 7148, one of three written with a capital in the 119th.
    expect(
      rollCallNumberIn(
        "On passage Passed by the Yeas and Nays: 341 - 88 (Roll No. 45). (text of amendment in the nature of a substitute: CR H1193-1297)",
        "house",
      ),
    ).toBe(45);
  });

  it("ignores a motion to reconsider that only cites an earlier vote", () => {
    // Cited up to weeks after the vote itself, so it can't date one.
    expect(
      rollCallNumberIn(
        "Motion by Senator Thune to reconsider the vote (Record Vote No. 38) by which cloture was not invoked on the motion to proceed to the measure entered in Senate.",
        "senate",
      ),
    ).toBeNull();
  });

  it.each([
    [
      "house",
      "Passed Senate by Yea-Nay Vote. 68 - 30. Record Vote Number: 12.",
    ],
    [
      "senate",
      "On passage Passed by the Yeas and Nays: 220 - 210 (Roll no. 456).",
    ],
    ["senate", "Passed Senate without amendment by Unanimous Consent."],
    ["house", "On passage Passed without objection."],
    ["senate", "Message on Senate action sent to the House."],
  ] as const)("finds no %s roll call in %j", (chamber, text) => {
    expect(rollCallNumberIn(text, chamber)).toBeNull();
  });
});

describe("evaluateRollCalls", () => {
  // Congress.gov dates an action to the day; fetch-bills stores UTC midnight.
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const cloture = (n: number) =>
    `Cloture on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 47 - 52. Record Vote Number: ${n}.`;

  it("flags a roll call Congress.gov recorded that still isn't stored", () => {
    const breaches = evaluateRollCalls("senate", {
      now: NOW,
      actions: [
        {
          billId: "house_bill-7008-119",
          actionDate: day("2026-06-11"),
          text: cloture(180),
        },
      ],
      stored: [],
    });
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("fetch-votes-senate");
    expect(breaches[0].detail).toContain(
      "1 Senate roll call Congress.gov recorded still not stored 36h",
    );
    expect(breaches[0].detail).toContain(
      "#180 on 2026-06-11 (house_bill-7008-119)",
    );
  });

  it("waits 36h past the vote's day, so Friday's votes have until Sunday", () => {
    // Voteview publishes overnight: Friday's roll calls land Saturday morning.
    // Fri 06-12's day ends 06-13 00:00 UTC, so it's due 06-14 12:00 UTC.
    const input = {
      actions: [
        {
          billId: "senate_bill-1-119",
          actionDate: day("2026-06-12"),
          text: cloture(181),
        },
      ],
      stored: [],
    };
    const at = (iso: string) =>
      evaluateRollCalls("senate", { ...input, now: new Date(iso) });
    expect(at("2026-06-13T20:00:00Z")).toEqual([]);
    expect(at("2026-06-14T12:00:00Z")).toEqual([]);
    expect(at("2026-06-14T13:00:00Z")).toHaveLength(1);
  });

  it("flags a House vote sooner: the Clerk posts it within minutes", () => {
    const input = {
      actions: [
        {
          billId: "house_resolution-5-120",
          actionDate: day("2026-06-12"),
          text: "On agreeing to the resolution Agreed to by the Yeas and Nays: 217 - 211 (Roll no. 6).",
        },
      ],
      stored: [],
    };
    const at = (iso: string) =>
      evaluateRollCalls("house", { ...input, now: new Date(iso) });
    // 24h past the end of that day, which is 06-13 00:00 UTC.
    expect(at("2026-06-14T00:00:00Z")).toEqual([]);
    const breaches = at("2026-06-14T01:00:00Z");
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("fetch-votes-house");
    expect(breaches[0].detail).toContain(
      "1 House roll call Congress.gov recorded still not stored 24h",
    );
    expect(breaches[0].detail).toContain(
      "#6 on 2026-06-12 (house_resolution-5-120)",
    );
  });

  it("matches a stored roll call by number within days of the vote", () => {
    const breaches = evaluateRollCalls("senate", {
      now: NOW,
      actions: [
        {
          billId: "house_bill-7008-119",
          actionDate: day("2026-06-11"),
          text: cloture(180),
        },
      ],
      // senate.gov times a vote (ET wall clock); Voteview dates it at midnight.
      stored: [
        {
          chamber: "senate",
          rollCallNumber: 180,
          votedAt: new Date("2026-06-11T18:42:00Z"),
        },
      ],
    });
    expect(breaches).toEqual([]);
  });

  it("doesn't count another session's or chamber's vote of that number as stored", () => {
    const breaches = evaluateRollCalls("senate", {
      now: NOW,
      actions: [
        {
          billId: "house_bill-7008-119",
          actionDate: day("2026-06-11"),
          text: cloture(180),
        },
      ],
      stored: [
        { chamber: "senate", rollCallNumber: 180, votedAt: day("2025-06-10") },
        { chamber: "senate", rollCallNumber: 179, votedAt: day("2026-06-11") },
        // The House's 180th, that very day.
        { chamber: "house", rollCallNumber: 180, votedAt: day("2026-06-11") },
      ],
    });
    expect(breaches).toHaveLength(1);
  });

  it("stays quiet through a recess, even with an old gap", () => {
    // The Senate left town after its 06-10 vote, which is stored. An earlier
    // vote went unstored, but it's past the lookback — a backfill job by now,
    // not a live stall, and it mustn't page for the rest of the recess.
    const breaches = evaluateRollCalls("senate", {
      now: NOW,
      actions: [
        {
          billId: "senate_bill-3-119",
          actionDate: day("2026-06-10"),
          text: cloture(175),
        },
        {
          billId: "senate_bill-4-119",
          actionDate: day("2026-06-08"),
          text: cloture(170),
        },
      ],
      stored: [
        { chamber: "senate", rollCallNumber: 175, votedAt: day("2026-06-10") },
      ],
    });
    expect(breaches).toEqual([]);
  });

  it("names each missing roll call once, oldest first, then counts the rest", () => {
    const breaches = evaluateRollCalls("senate", {
      now: NOW,
      actions: [
        // A bill's latest action and its action history name the same vote.
        {
          billId: "senate_bill-5-119",
          actionDate: day("2026-06-12"),
          text: cloture(186),
        },
        {
          billId: "senate_bill-5-119",
          actionDate: day("2026-06-12"),
          text: cloture(186),
        },
        ...[180, 181, 182, 183, 184, 185].map((n) => ({
          billId: `senate_bill-${n}-119`,
          actionDate: day("2026-06-11"),
          text: cloture(n),
        })),
      ],
      stored: [],
    });
    expect(breaches).toHaveLength(1);
    const { detail } = breaches[0];
    expect(detail).toContain("7 Senate roll calls Congress.gov recorded");
    expect(detail).toContain(
      "#180 on 2026-06-11 (senate_bill-180-119), #181 on 2026-06-11",
    );
    expect(detail).toContain(
      "#184 on 2026-06-11 (senate_bill-184-119), +2 more",
    );
    expect(detail).not.toContain("#186");
  });
});

describe("evaluateScheduler", () => {
  it("is quiet while the tick runs every few minutes", () => {
    expect(evaluateScheduler(NOW, hoursAgo(0.1))).toEqual([]);
  });

  it("flags a tick that has stopped for over 30 minutes", () => {
    const breaches = evaluateScheduler(NOW, hoursAgo(0.75));
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("cron-tick");
    expect(breaches[0].detail).toContain("hasn't run in 45m");
  });

  it("flags a tick that has never run (pg_cron not set up)", () => {
    const breaches = evaluateScheduler(NOW, null);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].detail).toContain("never run");
    expect(breaches[0].detail).toContain("setup-cron-tick.sql");
  });
});

describe("evaluateCronJobs", () => {
  const job = (overrides: Partial<CronJobSignal>): CronJobSignal => ({
    name: "fetch-votes",
    everyMinutes: 60,
    lastStartedAt: hoursAgo(0.5),
    lastSuccessAt: hoursAgo(0.5),
    lastStatus: "ok",
    consecutiveFailures: 0,
    lastResponse: '{"ok":true}',
    ...overrides,
  });

  it("gives hourly jobs 6h and slower jobs four of their periods", () => {
    expect(jobStaleLimitHours(30)).toBe(6);
    expect(jobStaleLimitHours(60)).toBe(6);
    expect(jobStaleLimitHours(180)).toBe(12);
    expect(jobStaleLimitHours(1440)).toBe(96);
  });

  it("is quiet for a job that succeeded recently", () => {
    expect(evaluateCronJobs(NOW, [job({})])).toEqual([]);
  });

  it("rides out a few failed hourly runs", () => {
    const failing = job({
      lastStartedAt: hoursAgo(0.1),
      lastSuccessAt: hoursAgo(4),
      lastStatus: "error",
      consecutiveFailures: 4,
    });
    expect(evaluateCronJobs(NOW, [failing])).toEqual([]);
  });

  it("flags a job with no success past its limit, with the last outcome", () => {
    const stuck = job({
      name: "backfill-bill-actions",
      lastStartedAt: hoursAgo(0.1),
      lastSuccessAt: hoursAgo(7),
      lastStatus: "timeout",
      consecutiveFailures: 7,
      lastResponse: "still running when the tick had to answer (285s budget)",
    });
    const breaches = evaluateCronJobs(NOW, [stuck]);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("backfill-bill-actions job");
    expect(breaches[0].detail).toContain(
      "no successful run in 7.0h (limit 6h)",
    );
    expect(breaches[0].detail).toContain("last run timeout: still running");
  });

  it("flags a job that has never succeeded after four tries", () => {
    const never = job({
      lastSuccessAt: null,
      consecutiveFailures: 4,
      lastStatus: "error",
    });
    expect(evaluateCronJobs(NOW, [never])[0].detail).toContain(
      "has never succeeded (4 failed runs)",
    );
    expect(
      evaluateCronJobs(NOW, [
        job({ lastSuccessAt: null, consecutiveFailures: 3 }),
      ]),
    ).toEqual([]);
  });

  it("skips a job the tick hasn't started yet", () => {
    expect(
      evaluateCronJobs(NOW, [
        job({ lastStartedAt: null, lastSuccessAt: null }),
      ]),
    ).toEqual([]);
  });
});

describe("evaluateCronBudget", () => {
  const DEC = new Date("2026-12-01T00:00:00Z");

  it("waits a day into the month before projecting", () => {
    expect(
      evaluateCronBudget(new Date("2026-12-01T20:00:00Z"), DEC, 50_000),
    ).toEqual([]);
  });

  it("is quiet on pace for the budget", () => {
    // 10 days in, 20,000s busy → 62,000s by Dec 31.
    expect(
      evaluateCronBudget(new Date("2026-12-11T00:00:00Z"), DEC, 20_000),
    ).toEqual([]);
  });

  it("flags a month on pace past the budget", () => {
    // 10 days in, 25,000s busy → 77,500s by Dec 31.
    const breaches = evaluateCronBudget(
      new Date("2026-12-11T00:00:00Z"),
      DEC,
      25_000,
    );
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("cron-budget");
    expect(breaches[0].detail).toContain("on pace for 77500s");
    expect(breaches[0].detail).toContain(`${CRON_BUSY_BUDGET_SECONDS}s budget`);
  });

  it("ignores a count left over from last month", () => {
    expect(
      evaluateCronBudget(
        new Date("2026-12-11T00:00:00Z"),
        new Date("2026-11-01T00:00:00Z"),
        999_999,
      ),
    ).toEqual([]);
  });
});

describe("rollCallPassed", () => {
  it("needs a majority to pass", () => {
    expect(rollCallPassed("passage", 419, 4)).toBe(true);
    expect(rollCallPassed("passage", 48, 51)).toBe(false);
    expect(rollCallPassed("passage", 50, 50)).toBe(false);
  });

  it("needs two-thirds to suspend the rules or override a veto", () => {
    expect(rollCallPassed("passage_suspension", 212, 206)).toBe(false);
    expect(rollCallPassed("passage_suspension", 290, 145)).toBe(true);
    expect(rollCallPassed("veto_override", 66, 34)).toBe(false);
    expect(rollCallPassed("veto_override", 67, 33)).toBe(true);
  });

  it("treats a roll call with no yeas or nays as failed", () => {
    expect(rollCallPassed("passage", 0, 0)).toBe(false);
  });
});

describe("evaluateBillStatusLag", () => {
  // Votes are stored as Eastern wall-clock time in UTC fields; NOW is in
  // daylight time, four hours behind.
  const votedHoursAgo = (h: number) => hoursAgo(h + 4);
  const vote = (overrides: Partial<PassageVoteSignal>): PassageVoteSignal => ({
    billId: "house_bill-185-119",
    currentStatus: "introduced",
    lastActionRefreshAt: hoursAgo(18),
    chamber: "house",
    rollCallNumber: 333,
    category: "passage",
    votedAt: votedHoursAgo(28.5),
    yea: 419,
    nay: 4,
    unread: false,
    ...overrides,
  });

  it("flags a bill still showing an earlier status hours after it passed", () => {
    const breaches = evaluateBillStatusLag(NOW, [vote({})]);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("bill-status");
    expect(breaches[0].detail).toContain(
      'house_bill-185-119 (House roll 333, 419–4, 28.5h ago; status still "introduced", actions last refreshed 18.0h ago)',
    );
  });

  it("gives the pipeline 24 hours from when the vote was cast", () => {
    const at = (h: number) =>
      evaluateBillStatusLag(NOW, [vote({ votedAt: votedHoursAgo(h) })]);
    // Read as UTC, the stored time would put this one 27 hours back.
    expect(at(23)).toEqual([]);
    expect(at(25)).toHaveLength(1);
  });

  it("ignores votes that failed, once we've read them", () => {
    expect(
      evaluateBillStatusLag(NOW, [
        vote({ category: "passage_suspension", yea: 212, nay: 206 }),
        vote({
          billId: "house_concurrent_resolution-93-119",
          chamber: "senate",
          yea: 48,
          nay: 51,
        }),
      ]),
    ).toEqual([]);
  });

  it("flags a vote we haven't read, whichever way it went", () => {
    // H.R. 11244 fell short of two-thirds on Dec 16 2026. A vote that failed
    // changes a bill's status too, so not having read it is still a fault.
    const breaches = evaluateBillStatusLag(NOW, [
      vote({
        billId: "house_bill-11244-119",
        category: "passage_suspension",
        yea: 205,
        nay: 216,
        unread: true,
      }),
    ]);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].detail).toContain("house_bill-11244-119");
  });

  it("ignores votes older than the lookback", () => {
    expect(
      evaluateBillStatusLag(NOW, [vote({ votedAt: hoursAgo(24 * 15) })]),
    ).toEqual([]);
  });

  it("lists each bill once, by its latest vote", () => {
    const breaches = evaluateBillStatusLag(NOW, [
      vote({ rollCallNumber: 300, votedAt: votedHoursAgo(40) }),
      vote({ rollCallNumber: 333 }),
    ]);
    expect(breaches[0].detail).toMatch(/^1 bill still shows/);
    expect(breaches[0].detail).toContain("roll 333");
    expect(breaches[0].detail).not.toContain("roll 300");
  });
});

describe("evaluateUnreadActions", () => {
  const DAY = 24;
  /** UTC midnight `days` days before NOW's own day. */
  const dayBefore = (days: number) => {
    const d = new Date(NOW.getTime() - days * DAY * 3_600_000);
    d.setUTCHours(0, 0, 0, 0);
    return d;
  };
  // H.R. 1520 as it stood in Dec 2026: signed, still "Passed House".
  const bill = (
    overrides: Partial<UnreadActionSignal> = {},
  ): UnreadActionSignal => ({
    billId: "house_bill-1520-119",
    currentStatus: "pass_back_house",
    latestActionText: "Signed by President.",
    latestActionDate: dayBefore(3),
    congressUpdatedAt: dayBefore(3),
    lastActionRefreshAt: hoursAgo(3 * DAY),
    ...overrides,
  });

  it("flags a bill whose latest action we haven't read", () => {
    const breaches = evaluateUnreadActions(NOW, [bill()]);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("bill-actions");
    expect(breaches[0].detail).toMatch(/^1 bill may show an old status/);
    expect(breaches[0].detail).toContain(
      'house_bill-1520-119 ("pass_back_house"',
    );
    expect(breaches[0].detail).toContain("Signed by President.");
  });

  it("gives the job a day from the end of the day it was posted", () => {
    const at = (days: number) =>
      evaluateUnreadActions(NOW, [
        bill({
          latestActionDate: dayBefore(days),
          congressUpdatedAt: dayBefore(days),
        }),
      ]);
    expect(at(1)).toEqual([]);
    expect(at(2)).toHaveLength(1);
  });

  it("waits for an action Congress.gov posted days late", () => {
    expect(
      evaluateUnreadActions(NOW, [bill({ congressUpdatedAt: dayBefore(1) })]),
    ).toEqual([]);
  });

  it("isn't put off for good by a bill that keeps changing", () => {
    expect(
      evaluateUnreadActions(NOW, [
        bill({
          latestActionDate: dayBefore(6),
          congressUpdatedAt: dayBefore(0),
        }),
      ]),
    ).toHaveLength(1);
  });

  it("counts from the action's own day when the update day is unknown", () => {
    expect(
      evaluateUnreadActions(NOW, [bill({ congressUpdatedAt: null })]),
    ).toHaveLength(1);
  });

  it("ignores actions older than the lookback", () => {
    expect(
      evaluateUnreadActions(NOW, [
        bill({
          latestActionDate: dayBefore(16),
          congressUpdatedAt: dayBefore(16),
        }),
      ]),
    ).toEqual([]);
  });

  it("names the oldest few and counts the rest", () => {
    const [breach] = evaluateUnreadActions(
      NOW,
      Array.from({ length: 7 }, (_, i) =>
        bill({
          billId: `house_bill-${i}-119`,
          latestActionDate: dayBefore(4 + i),
          congressUpdatedAt: null,
        }),
      ),
    );
    expect(breach.detail).toMatch(/^7 bills .*: house_bill-6-119 /);
    expect(breach.detail).toContain("+2 more");
    expect(breach.detail).not.toContain("house_bill-1-119");
  });
});

describe("evaluateBillContentLag", () => {
  const DAY = 24;
  // H.R. 185 as it stood in Dec 2026: rewritten, through both chambers, and
  // last read three months before.
  const bill = (overrides: Partial<BillContentSignal>): BillContentSignal => ({
    billId: "house_bill-185-119",
    currentStatus: "passed_bill",
    currentStatusDate: hoursAgo(7 * DAY),
    lastActionRefreshAt: hoursAgo(7 * DAY),
    contentReadAt: hoursAgo(90 * DAY),
    ...overrides,
  });

  it("flags a bill that hasn't been read since its status changed", () => {
    const breaches = evaluateBillContentLag(NOW, [bill({})]);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("bill-content");
    expect(breaches[0].detail).toContain(
      'house_bill-185-119 ("passed_bill" since 2026-06-09, last read 2026-03-18)',
    );
  });

  it("flags a bill that has never been read", () => {
    const [breach] = evaluateBillContentLag(NOW, [
      bill({ contentReadAt: null }),
    ]);
    expect(breach.detail).toContain("last read never");
  });

  it("is quiet once it's been read", () => {
    expect(
      evaluateBillContentLag(NOW, [bill({ contentReadAt: hoursAgo(6 * DAY) })]),
    ).toEqual([]);
  });

  it("gives the job three days, and stops asking after two weeks", () => {
    const at = (h: number) =>
      evaluateBillContentLag(NOW, [
        bill({ currentStatusDate: hoursAgo(h), lastActionRefreshAt: null }),
      ]);
    expect(at(71)).toEqual([]);
    expect(at(73)).toHaveLength(1);
    expect(at(13 * DAY)).toHaveLength(1);
    expect(at(15 * DAY)).toEqual([]);
  });

  it("counts from when we worked the statuses out again, if that was later", () => {
    // Which changes them without a new read of the bill's actions.
    const rechecked = (h: number) =>
      evaluateBillContentLag(NOW, [bill({})], hoursAgo(h));
    expect(rechecked(1)).toEqual([]);
    expect(rechecked(71)).toEqual([]);
    expect(rechecked(73)).toHaveLength(1);
  });

  it("counts from when we learned the status, if that was later", () => {
    // S. 3257, Dec 2026: its status reached us days after the day it's dated.
    const learned = (h: number) =>
      evaluateBillContentLag(NOW, [
        bill({
          currentStatusDate: hoursAgo(5 * DAY),
          lastActionRefreshAt: hoursAgo(h),
        }),
      ]);
    expect(learned(1)).toEqual([]);
    expect(learned(71)).toEqual([]);
    expect(learned(73)).toHaveLength(1);
  });

  it("names the oldest few and counts the rest", () => {
    const breaches = evaluateBillContentLag(
      NOW,
      Array.from({ length: 7 }, (_, i) =>
        bill({
          billId: `house_bill-${i}-119`,
          currentStatusDate: hoursAgo((4 + i) * DAY),
        }),
      ),
    );
    expect(breaches).toHaveLength(1);
    expect(breaches[0].detail).toMatch(/^7 bills .*: house_bill-6-119 /);
    expect(breaches[0].detail).toContain("+2 more");
    expect(breaches[0].detail).not.toContain("house_bill-1-119");
  });
});

describe("evaluateMissingBills", () => {
  const LAST_RUN =
    '{"ok":true,"stillMissing":1,"examples":["house_bill-945-119"]}';

  it("flags a gap that has stayed open, and says what the last run found", () => {
    const breaches = evaluateMissingBills(NOW, hoursAgo(49), LAST_RUN);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].pipeline).toBe("missing-bills");
    expect(breaches[0].detail).toMatch(/^for 49\.0h .*\(limit 48h\)/);
    expect(breaches[0].detail).toContain("house_bill-945-119");
  });

  it("gives the job time to import what it finds", () => {
    expect(evaluateMissingBills(NOW, hoursAgo(48), LAST_RUN)).toEqual([]);
    const job = CRON_JOBS.find((j) => j.name === "backfill-missing-bills")!;
    expect(MISSING_BILLS_LIMIT_HOURS).toBeGreaterThanOrEqual(
      (8 * job.everyMinutes) / 60,
    );
  });

  it("waits for the job's first run", () => {
    expect(evaluateMissingBills(NOW, null, null)).toEqual([]);
  });
});
