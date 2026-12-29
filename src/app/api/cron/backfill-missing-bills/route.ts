import { NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/timing-safe-equal";
import { prisma } from "@/lib/prisma";
import { backfillMissingBills } from "@/lib/missing-bills";
import { reportError } from "@/lib/error-reporting";

/**
 * GET /api/cron/backfill-missing-bills
 *
 * Compares the bill numbers we have with Congress.gov's lists and imports the
 * bills we lack (see lib/missing-bills), up to `limit` a run, at two requests
 * each. What a run can't bring in isn't an error here: ingest-health alerts if
 * bills are still missing two days on.
 *
 * Protected by CRON_SECRET. Idempotent and self-resuming.
 */

export const maxDuration = 60;
// The run ends here, whatever is in flight: backfill-bill-text, which shares
// its tick, takes about this long, so the time costs little.
const DEADLINE_MS = 50_000;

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
    200,
    Math.max(1, parseInt(url.searchParams.get("limit") ?? "200", 10)),
  );

  const started = Date.now();
  try {
    const result = await backfillMissingBills(prisma, {
      limit,
      deadlineMs: DEADLINE_MS,
    });
    const elapsedMs = Date.now() - started;
    console.log(`[backfill-missing-bills] done in ${elapsedMs}ms`, result);
    return NextResponse.json({ ok: true, ...result, elapsedMs });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[backfill-missing-bills] failed:`, msg);
    await reportError(error instanceof Error ? error : new Error(msg), {
      context: "backfill-missing-bills cron",
    });
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
