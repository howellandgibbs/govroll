import { NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/timing-safe-equal";
import { prisma } from "@/lib/prisma";
import { reportError } from "@/lib/error-reporting";
import { runTick } from "@/lib/cron-tick";
import { CRON_HANDLERS } from "./handlers";

/**
 * GET /api/cron/tick
 *
 * The ingest dispatcher. Supabase pg_cron calls it every 5 minutes through
 * pg_net (scripts/setup-cron-tick.sql), and it runs every job in
 * src/lib/cron-schedule.ts that is due, side by side in this one request.
 * GitHub Actions no longer schedules the jobs: by Dec 2026 it ran each about
 * once a day, whatever the schedule said.
 *
 * `?dryRun=1` lists the jobs that are due without claiming or running them.
 *
 * Answers 200 once the tick has run, even when some jobs failed: each job's
 * outcome is on its CronJob row, the routes alert on their own errors, and
 * ingest-health pages when a job stops succeeding. A 500 means the tick itself
 * broke (usually the database).
 *
 * Protected by CRON_SECRET.
 */

// Cloud Run's request timeout (300s) is the real limit; the engine answers
// by 285s (TICK_DEADLINE_MS).
export const maxDuration = 300;

export async function GET(request: Request) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    console.error("CRON_SECRET is not configured");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const auth = request.headers.get("authorization");
  if (!timingSafeEqualStr(auth, `Bearer ${expected}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const dryRun = url.searchParams.get("dryRun") === "1";

  try {
    const result = await runTick({
      db: prisma,
      handlers: CRON_HANDLERS,
      secret: expected,
      origin: url.origin,
      dryRun,
      onCrash: (name, error) =>
        reportError(new Error(`cron job ${name} threw instead of answering`), {
          context: "cron tick",
          job: name,
          error: String(error),
        }),
    });

    if (!dryRun) {
      const ran = result.ran
        .map(
          (r) => `${r.name}=${r.status}/${(r.durationMs / 1000).toFixed(1)}s`,
        )
        .join(" ");
      console.log(
        `[tick] ${result.ran.length} job(s) in ${(result.durationMs / 1000).toFixed(1)}s ${ran}`.trim(),
      );
    }

    return NextResponse.json({
      ok: true,
      dryRun,
      startedAt: result.startedAt.toISOString(),
      durationMs: result.durationMs,
      due: result.due,
      contended: result.contended,
      ran: result.ran.map(({ name, status, httpStatus, durationMs }) => ({
        name,
        status,
        httpStatus,
        durationMs,
      })),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[tick] failed:`, msg);
    await reportError(error instanceof Error ? error : new Error(msg), {
      context: "cron tick",
    });
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
