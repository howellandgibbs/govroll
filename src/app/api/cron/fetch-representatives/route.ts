import { NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/timing-safe-equal";
import { fetchRepresentativesFunction } from "@/scripts/fetch-representatives";
import { reportError } from "@/lib/error-reporting";

/**
 * GET /api/cron/fetch-representatives
 *
 * Makes the Representative table match the unitedstates/congress-legislators
 * roster (see congress-legislators.ts): new members, changed details, and who
 * has left.
 *
 * Runs hourly (cron-schedule.ts). The list changes rarely, but when it does the
 * site is wrong until the next run, and after Jan 3 of an odd year it is wrong
 * about more than a hundred people.
 *
 * Idempotent, and writes only the rows that changed. Protected by CRON_SECRET.
 */

// An ordinary run downloads one file, reads the table and writes a row or two.
// The first run after a new Congress convenes writes some 600 rows, one at a
// time (everybody in the House starts a new term), and downloads the 13.5 MB
// file of former members too.
export const maxDuration = 120;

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

  const start = Date.now();
  try {
    const result = await fetchRepresentativesFunction();
    const ms = Date.now() - start;
    console.log(`[fetch-representatives cron] completed in ${ms}ms`);
    return NextResponse.json({ ok: true, ms, ...result });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[fetch-representatives cron] failed:`, msg);
    await reportError(error instanceof Error ? error : new Error(msg), {
      context: "fetch-representatives cron",
    });
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
