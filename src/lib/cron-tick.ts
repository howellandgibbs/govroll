/**
 * The /api/cron/tick engine: claim every due job (src/lib/cron-schedule.ts),
 * run them side by side in this request, honoring `after`, and record each
 * outcome on its CronJob row.
 *
 * Jobs run in-process: each one's route handler is called with a Request that
 * carries the cron secret, exactly as the integration tests call them, so a
 * job behaves the same whether the tick or a manual workflow_dispatch runs it.
 *
 * Claims are atomic (one INSERT … ON CONFLICT … WHERE per job), so overlapping
 * ticks can't both run a job. A run still going when the tick must answer is
 * recorded as a timeout and keeps its lease, which blocks a second copy until
 * the lease runs out.
 *
 * The DB client and handlers are passed in so the engine can be tested
 * against a real database with stand-in handlers.
 */
import type { PrismaClient } from "@/generated/prisma/client";
import {
  CRON_JOBS,
  TICK_ROW,
  dueJobs,
  monthStart,
  type CronJobSpec,
} from "./cron-schedule";

export type CronHandler = (request: Request) => Promise<Response>;

export type JobStatus = "ok" | "error" | "timeout";

export interface JobRunResult {
  name: string;
  status: JobStatus;
  httpStatus: number | null;
  durationMs: number;
  /** Truncated response body, or the error. */
  response: string;
}

export interface TickResult {
  startedAt: Date;
  durationMs: number;
  /** Due jobs this tick ran. */
  ran: JobRunResult[];
  /** Due jobs another tick claimed first. */
  contended: string[];
  /** With dryRun: the jobs that are due. Nothing is claimed or run. */
  due: string[];
}

/** The tick answers by this point: Cloud Run's request timeout is 300s, and
 *  pg_net gives up at 295s (scripts/setup-cron-tick.sql). fetch-bills, the
 *  longest job, stops itself at 280s. */
export const TICK_DEADLINE_MS = 285_000;

/** How long a claim holds its job: past the tick deadline, so a run that
 *  outlives its tick can't be started again by the next one. */
export const LEASE_MS = 6 * 60_000;

const RESPONSE_CHARS = 2_000;

export interface RunTickOptions {
  db: PrismaClient;
  handlers: Readonly<Record<string, CronHandler>>;
  secret: string;
  /** Origin for the Requests handed to the handlers (they read only their
   *  query string from the URL). */
  origin: string;
  specs?: readonly CronJobSpec[];
  clock?: () => Date;
  deadlineMs?: number;
  dryRun?: boolean;
  /** Called once per job that throws instead of answering (routes report
   *  their own failures; an escaped exception would otherwise go unseen). */
  onCrash?: (name: string, error: unknown) => Promise<void> | void;
}

export async function runTick(opts: RunTickOptions): Promise<TickResult> {
  const clock = opts.clock ?? (() => new Date());
  const specs = opts.specs ?? CRON_JOBS;
  const startedAt = clock();
  // Real time, not `clock`: the clock decides slots and stamps (tests pin
  // it), while the deadline is about how long this request has been open.
  const startedMs = Date.now();
  const deadlineAt = startedMs + (opts.deadlineMs ?? TICK_DEADLINE_MS);

  const rows = await opts.db.cronJob.findMany({
    select: {
      name: true,
      lastSlotAt: true,
      leaseUntil: true,
      periodStart: true,
      periodBusySeconds: true,
    },
  });
  const due = dueJobs(startedAt, specs, rows);

  if (opts.dryRun) {
    return {
      startedAt,
      durationMs: Date.now() - startedMs,
      ran: [],
      contended: [],
      due: due.map((d) => d.spec.name),
    };
  }

  await opts.db.cronJob.upsert({
    where: { name: TICK_ROW },
    create: { name: TICK_ROW, lastStartedAt: startedAt },
    update: { lastStartedAt: startedAt },
  });

  const leaseUntil = new Date(startedAt.getTime() + LEASE_MS);
  const claimed: CronJobSpec[] = [];
  const contended: string[] = [];
  for (const { spec, slot } of due) {
    const won = await opts.db.$queryRaw<{ name: string }[]>`
      INSERT INTO "CronJob" ("name", "lastSlotAt", "leaseUntil", "lastStartedAt", "updatedAt")
      VALUES (${spec.name}, ${slot}, ${leaseUntil}, ${startedAt}, ${startedAt})
      ON CONFLICT ("name") DO UPDATE SET
        "lastSlotAt" = EXCLUDED."lastSlotAt",
        "leaseUntil" = EXCLUDED."leaseUntil",
        "lastStartedAt" = EXCLUDED."lastStartedAt",
        "updatedAt" = EXCLUDED."updatedAt"
      WHERE ("CronJob"."lastSlotAt" IS NULL OR "CronJob"."lastSlotAt" < EXCLUDED."lastSlotAt")
        AND ("CronJob"."leaseUntil" IS NULL OR "CronJob"."leaseUntil" <= EXCLUDED."lastStartedAt")
      RETURNING "name"
    `;
    if (won.length > 0) claimed.push(spec);
    else contended.push(spec.name);
  }

  const period = monthStart(startedAt);
  const busyBefore = new Map(
    rows.map((r) => [
      r.name,
      r.periodStart?.getTime() === period.getTime() ? r.periodBusySeconds : 0,
    ]),
  );

  const record = async (r: JobRunResult, finishedAt: Date) => {
    const ok = r.status === "ok";
    try {
      await opts.db.cronJob.update({
        where: { name: r.name },
        data: {
          lastFinishedAt: finishedAt,
          lastStatus: r.status,
          lastHttpStatus: r.httpStatus,
          lastDurationMs: r.durationMs,
          lastResponse: r.response,
          ...(ok ? { lastSuccessAt: finishedAt } : {}),
          consecutiveFailures: ok ? 0 : { increment: 1 },
          // A timed-out run may still be going: keep its lease.
          ...(r.status === "timeout" ? {} : { leaseUntil: null }),
          periodStart: period,
          periodBusySeconds:
            (busyBefore.get(r.name) ?? 0) + r.durationMs / 1000,
        },
      });
    } catch (error) {
      console.error(`[tick] couldn't record ${r.name}:`, error);
    }
  };

  const runs = new Map<string, Promise<JobRunResult>>();
  for (const spec of claimed) {
    const deps = (spec.after ?? []).flatMap((d) => {
      const p = runs.get(d);
      return p ? [p] : [];
    });
    runs.set(
      spec.name,
      (async () => {
        await Promise.allSettled(deps);
        const result = await runJob(spec, opts, deadlineAt);
        if (result.status === "error" && result.httpStatus === null) {
          await opts.onCrash?.(spec.name, result.response);
        }
        await record(result, clock());
        return result;
      })(),
    );
  }
  const ran = await Promise.all(runs.values());

  const finishedAt = clock();
  const durationMs = Date.now() - startedMs;
  const summary = ran
    .map((r) => `${r.name} ${r.status} ${(r.durationMs / 1000).toFixed(1)}s`)
    .join(", ");
  await opts.db.cronJob.update({
    where: { name: TICK_ROW },
    data: {
      lastFinishedAt: finishedAt,
      lastSuccessAt: finishedAt,
      lastStatus: "ok",
      lastDurationMs: durationMs,
      lastResponse: (summary || "nothing due").slice(0, RESPONSE_CHARS),
      periodStart: period,
      periodBusySeconds: (busyBefore.get(TICK_ROW) ?? 0) + durationMs / 1000,
    },
  });

  return { startedAt, durationMs, ran, contended, due: [] };
}

async function runJob(
  spec: CronJobSpec,
  opts: RunTickOptions,
  deadlineAt: number,
): Promise<JobRunResult> {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const handler = opts.handlers[spec.name];
  if (!handler) {
    return {
      name: spec.name,
      status: "error",
      httpStatus: null,
      durationMs: 0,
      response: `no handler registered for ${spec.name}`,
    };
  }
  const remaining = deadlineAt - started;
  if (remaining <= 0) {
    return {
      name: spec.name,
      status: "timeout",
      httpStatus: null,
      durationMs: 0,
      response:
        "never started: the tick's deadline passed while it waited on its dependencies",
    };
  }

  const url = new URL(`/api/cron/${spec.name}`, opts.origin);
  for (const [k, v] of Object.entries(spec.search ?? {})) {
    url.searchParams.set(k, v);
  }
  const request = new Request(url, {
    headers: {
      authorization: `Bearer ${opts.secret}`,
      accept: "application/json",
    },
  });

  const work = (async () => {
    const res = await handler(request);
    return { status: res.status, body: await res.text() };
  })();
  // If the deadline wins the race, `work` may still reject later; mark that
  // handled so it can't surface as an unhandled rejection.
  work.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), remaining);
  });
  try {
    const outcome = await Promise.race([work, deadline]);
    if (outcome === null) {
      return {
        name: spec.name,
        status: "timeout",
        httpStatus: null,
        durationMs: elapsed(),
        response: `still running when the tick had to answer (${Math.round(remaining / 1000)}s budget)`,
      };
    }
    const ok = outcome.status >= 200 && outcome.status < 300;
    return {
      name: spec.name,
      status: ok ? "ok" : "error",
      httpStatus: outcome.status,
      durationMs: elapsed(),
      response: outcome.body.slice(0, RESPONSE_CHARS),
    };
  } catch (error) {
    const text =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    return {
      name: spec.name,
      status: "error",
      httpStatus: null,
      durationMs: elapsed(),
      response: text.slice(0, RESPONSE_CHARS),
    };
  } finally {
    clearTimeout(timer);
  }
}
