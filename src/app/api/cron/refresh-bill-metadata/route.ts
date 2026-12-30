import { NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/timing-safe-equal";
import { refreshBillMetadataFunction } from "@/scripts/refresh-bill-metadata";
import { reportError } from "@/lib/error-reporting";

/**
 * GET /api/cron/refresh-bill-metadata
 *
 * Fast metadata-only refresh — sponsor, policyArea, latestAction, CRS
 * summary. No XML downloads. ~2-3s per bill. Targets bills with a metadata
 * gap (missing sponsor, sponsorBioguideId, policyArea, or CRS summary): live
 * bills without a policyArea, then the least recently refreshed. See
 * refreshBillMetadataFunction for the cursor rationale.
 *
 * Query params:
 *   - limit (default 25, max 50) — how many bills to process this invocation
 *
 * Idempotent (repeated runs re-refresh the same bills cheaply). Run by the
 * cron tick (src/lib/cron-schedule.ts). Protected by CRON_SECRET.
 */

// Only Vercel enforces maxDuration. On Cloud Run, DEADLINE_MS is what ends a
// slow run: no new bill starts after it, and a bill already in flight gives up
// within ~48s. That keeps this job about as long as the hourly status chain it
// shares a tick with, so it adds little to the tick's billed time.
export const maxDuration = 120;
const DEADLINE_MS = 55_000;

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
  const limit = Math.min(
    50,
    Math.max(1, parseInt(url.searchParams.get("limit") ?? "25", 10)),
  );

  const start = Date.now();
  try {
    const result = await refreshBillMetadataFunction(limit, {
      deadlineMs: DEADLINE_MS,
    });
    const ms = Date.now() - start;
    console.log(`[refresh-bill-metadata cron] ${limit} bills in ${ms}ms`);
    return NextResponse.json({
      ok: true,
      ms,
      limit,
      refreshed: result.ok,
      failed: result.failed,
      timedOut: result.timedOut,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[refresh-bill-metadata cron] failed:`, msg);
    await reportError(error instanceof Error ? error : new Error(msg), {
      context: "refresh-bill-metadata cron",
    });
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
