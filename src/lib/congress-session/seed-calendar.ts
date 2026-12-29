import { PrismaClient } from "@/generated/prisma/client";
import type { ScheduleWindow } from "./schedule";
import type { Chamber } from "./types";

/**
 * 2026 and 2027 non-session calendars — idempotent seed for CongressRecess.
 *
 * Scope: the days each chamber's calendar leaves without business. Weekends
 * between session weeks are handled by a rule in schedule.ts; we don't need
 * them in the DB. For 2026 that's only the *named* multi-day blocks (district
 * work periods, holidays, the August/Election recesses). For 2027 it's also
 * the House's Fridays and Mondays without votes, so that "Returns" is never a
 * day off.
 *
 * Sources:
 *   House 2026:  https://www.majorityleader.gov/uploadedfiles/legislative_2026_calendar_119_house.pdf
 *                cross-verified against https://rollcall.com/2025/11/18/house-2026-calendar-midterm-elections/
 *                and https://pressgallery.house.gov/schedules/2026-house-calendar
 *   Senate 2026: https://www.senate.gov/legislative/2026_schedule.htm
 *   House 2027:  https://pressgallery.house.gov/2027-house-calendar, the
 *                majority leader's one-page calendar and quick-reference PDF.
 *                It marks 132 days for votes; every other day is off.
 *   Senate 2027: https://www.senate.gov/legislative/2027_schedule.htm
 *                (tentative, dated Dec 3, 2026)
 *   Year end:    The 119th Congress has no votes left. The House declared a
 *                district work period on Dec 21, 2026 for the rest of it, and
 *                the Senate meets only in pro forma sessions until Jan 3
 *                (Congressional Record, Dec 19, 2026, pp. S6853-S6854). The new
 *                Congress opens on Sunday, Jan 3, 2027: see OPENING_DAY in
 *                schedule.ts.
 *
 * Update cadence: re-seed yearly when the new calendar is published
 * (typically Nov–Dec for the following year). Add the next year's rows
 * next to these; old rows can stay for historical queries. Run each year's
 * last row to its last day off: the end of the last row is where the site
 * stops claiming to know the schedule.
 */

export interface RecessRow extends ScheduleWindow {
  chamber: Chamber;
}

const RECESSES_2026: RecessRow[] = [
  // ── HOUSE ─────────────────────────────────────────────────────────────
  {
    chamber: "house",
    startDate: "2026-01-01",
    endDate: "2026-01-05",
    label: "New Year's / Pre-Session",
  },
  {
    chamber: "house",
    startDate: "2026-01-16",
    endDate: "2026-01-19",
    label: "Martin Luther King Jr. Day District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-01-24",
    endDate: "2026-02-01",
    label: "January District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-02-13",
    endDate: "2026-02-22",
    label: "Presidents' Day District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-03-07",
    endDate: "2026-03-15",
    label: "Early March District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-03-21",
    endDate: "2026-04-13",
    label: "Spring / Easter-Passover District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-04-25",
    endDate: "2026-05-03",
    label: "Late April District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-05-22",
    endDate: "2026-06-01",
    label: "Memorial Day District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-06-12",
    endDate: "2026-06-22",
    label: "Juneteenth District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-07-03",
    endDate: "2026-07-12",
    label: "Independence Day District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-07-25",
    endDate: "2026-08-30",
    label: "August Recess",
  },
  {
    chamber: "house",
    startDate: "2026-09-05",
    endDate: "2026-09-13",
    label: "Labor Day District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-10-02",
    endDate: "2026-11-08",
    label: "Election Recess",
  },
  {
    chamber: "house",
    startDate: "2026-11-21",
    endDate: "2026-11-29",
    label: "Thanksgiving District Work Period",
  },
  {
    chamber: "house",
    startDate: "2026-12-18",
    endDate: "2027-01-02",
    label: "Year-End Recess",
  },

  // ── SENATE ────────────────────────────────────────────────────────────
  {
    chamber: "senate",
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    label: "New Year's Day",
  },
  {
    chamber: "senate",
    startDate: "2026-01-19",
    endDate: "2026-01-23",
    label: "State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-02-16",
    endDate: "2026-02-20",
    label: "Presidents' Day State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-03-30",
    endDate: "2026-04-10",
    label: "State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-05-04",
    endDate: "2026-05-08",
    label: "State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-05-25",
    endDate: "2026-05-29",
    label: "Memorial Day State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-06-19",
    endDate: "2026-06-19",
    label: "Juneteenth",
  },
  {
    chamber: "senate",
    startDate: "2026-06-29",
    endDate: "2026-07-10",
    label: "Independence Day State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-08-10",
    endDate: "2026-09-11",
    label: "August Recess",
  },
  {
    chamber: "senate",
    startDate: "2026-10-05",
    endDate: "2026-11-06",
    label: "Election State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-11-11",
    endDate: "2026-11-13",
    label: "Veterans Day",
  },
  {
    chamber: "senate",
    startDate: "2026-11-23",
    endDate: "2026-11-27",
    label: "Thanksgiving State Work Period",
  },
  {
    chamber: "senate",
    startDate: "2026-12-21",
    endDate: "2027-01-02",
    label: "Year-End Recess",
  },
];

/** Both ends inclusive: [first day off, last day off, label]. */
type DaysOff = [start: string, end: string, label: string];

const HOUSE_2027: DaysOff[] = [
  ["2027-01-08", "2027-01-08", "No votes scheduled"],
  [
    "2027-01-15",
    "2027-01-24",
    "Martin Luther King Jr. Day District Work Period",
  ],
  ["2027-01-29", "2027-02-01", "No votes scheduled"],
  ["2027-02-12", "2027-02-21", "Presidents' Day District Work Period"],
  ["2027-02-26", "2027-02-26", "No votes scheduled"],
  ["2027-03-05", "2027-03-08", "No votes scheduled"],
  ["2027-03-15", "2027-03-15", "No votes scheduled"],
  ["2027-03-20", "2027-04-05", "Spring District Work Period"],
  ["2027-04-16", "2027-04-25", "April District Work Period"],
  ["2027-04-30", "2027-04-30", "No votes scheduled"],
  ["2027-05-07", "2027-05-16", "May District Work Period"],
  ["2027-05-21", "2027-05-21", "No votes scheduled"],
  ["2027-05-28", "2027-06-07", "Memorial Day District Work Period"],
  ["2027-06-18", "2027-06-21", "Juneteenth"],
  ["2027-06-26", "2027-07-12", "Independence Day District Work Period"],
  ["2027-07-23", "2027-07-23", "No votes scheduled"],
  ["2027-07-30", "2027-09-06", "August Recess"],
  ["2027-09-17", "2027-09-20", "No votes scheduled"],
  ["2027-10-01", "2027-10-11", "October District Work Period"],
  ["2027-10-15", "2027-10-18", "No votes scheduled"],
  ["2027-10-29", "2027-11-07", "Early November District Work Period"],
  ["2027-11-11", "2027-11-12", "Veterans Day"],
  ["2027-11-20", "2027-11-29", "Thanksgiving District Work Period"],
  ["2027-12-10", "2027-12-10", "No votes scheduled"],
  ["2027-12-17", "2027-12-31", "Year-End Recess"],
];

const SENATE_2027: DaysOff[] = [
  ["2027-01-18", "2027-01-22", "State Work Period"],
  ["2027-02-15", "2027-02-19", "Presidents' Day State Work Period"],
  ["2027-03-22", "2027-04-02", "State Work Period"],
  ["2027-04-19", "2027-04-23", "State Work Period"],
  ["2027-05-10", "2027-05-14", "State Work Period"],
  ["2027-05-31", "2027-06-04", "Memorial Day State Work Period"],
  ["2027-06-18", "2027-06-18", "Juneteenth"],
  ["2027-06-28", "2027-07-09", "Independence Day State Work Period"],
  ["2027-08-02", "2027-09-10", "August Recess"],
  ["2027-10-01", "2027-10-01", "No session scheduled"],
  ["2027-10-11", "2027-10-15", "Columbus Day State Work Period"],
  ["2027-11-11", "2027-11-12", "Veterans Day"],
  ["2027-11-22", "2027-11-26", "Thanksgiving State Work Period"],
  ["2027-12-20", "2027-12-31", "Year-End Recess"],
];

const rowsFor =
  (chamber: Chamber) =>
  ([startDate, endDate, label]: DaysOff): RecessRow => ({
    chamber,
    startDate,
    endDate,
    label,
  });

export const RECESSES: RecessRow[] = [
  ...RECESSES_2026,
  ...HOUSE_2027.map(rowsFor("house")),
  ...SENATE_2027.map(rowsFor("senate")),
];

const rowId = (r: { chamber: string; startDate: string; endDate: string }) =>
  `${r.chamber}:${r.startDate}:${r.endDate}`;

/**
 * Makes the table match the rows above — safe to call from the cron endpoint
 * on every run, and it writes only what differs.
 *
 * A row's id holds its dates, so correcting a date makes a new row; the old one
 * has to go, or its days off would go on counting. Only rows whose id has that
 * form are removed: any other was put there by hand.
 */
export async function ensureRecessesSeeded(
  prisma: PrismaClient,
  rows: RecessRow[] = RECESSES,
): Promise<{ written: number; removed: number }> {
  const stored = await prisma.congressRecess.findMany();
  const labels = new Map(stored.map((r) => [r.id, r.label]));
  const wanted = new Set(rows.map(rowId));

  const changed = rows.filter((r) => labels.get(rowId(r)) !== r.label);
  const dropped = stored
    .filter(
      (r) =>
        !wanted.has(r.id) &&
        r.id ===
          rowId({
            chamber: r.chamber,
            startDate: r.startDate.toISOString().slice(0, 10),
            endDate: r.endDate.toISOString().slice(0, 10),
          }),
    )
    .map((r) => r.id);

  if (changed.length > 0 || dropped.length > 0) {
    // Together, so no reader ever sees a break twice or not at all.
    await prisma.$transaction([
      prisma.congressRecess.deleteMany({ where: { id: { in: dropped } } }),
      ...changed.map((r) =>
        prisma.congressRecess.upsert({
          where: { id: rowId(r) },
          create: {
            id: rowId(r),
            chamber: r.chamber,
            startDate: new Date(r.startDate),
            endDate: new Date(r.endDate),
            label: r.label,
          },
          update: { label: r.label },
        }),
      ),
    ]);
  }
  return { written: changed.length, removed: dropped.length };
}
