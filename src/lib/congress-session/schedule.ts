/**
 * Which days a chamber is due to meet for business, read off its published
 * calendar. Everything here is plain math on Eastern calendar days
 * ("2027-01-03"), with no database or Prisma import, so the status line and the
 * month grid in the browser follow the same rule.
 */

/** Days a chamber's calendar leaves without business, first and last included. */
export interface ScheduleWindow {
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  label: string;
}

/**
 * The 120th Congress opens at noon Eastern on Sunday, January 3, 2027 (U.S.
 * Const. amend. XX; both chambers' 2027 calendars list the day). It has to be
 * named because a weekend otherwise counts as time off.
 */
export const OPENING_DAY = "2027-01-03";
export const OPENS_AT = new Date("2027-01-03T12:00:00-05:00");

/** A holiday or a Friday without votes is a gap in the calendar, not a recess. */
const SHORTEST_RECESS_DAYS = 5;

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function isWeekend(day: string): boolean {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6;
}

export function windowOn<W extends ScheduleWindow>(
  windows: readonly W[],
  day: string,
): W | null {
  return windows.find((w) => w.startDate <= day && day <= w.endDate) ?? null;
}

export function isRecess(w: ScheduleWindow): boolean {
  return addDays(w.startDate, SHORTEST_RECESS_DAYS - 1) <= w.endDate;
}

/**
 * Is the chamber due to meet for business on this day? Null outside the
 * calendar we have, which runs from the first day off in it to the last.
 */
export function isSessionDay(
  day: string,
  windows: readonly ScheduleWindow[],
): boolean | null {
  if (day === OPENING_DAY) return true;
  if (isWeekend(day) || windowOn(windows, day)) return false;
  const published =
    windows.some((w) => w.startDate <= day) &&
    windows.some((w) => day <= w.endDate);
  return published || null;
}

/** The first session day after this one, or null if the calendar ends first. */
export function nextSessionDay(
  after: string,
  windows: readonly ScheduleWindow[],
): string | null {
  for (let day = addDays(after, 1); ; day = addDays(day, 1)) {
    const due = isSessionDay(day, windows);
    if (due === null) return null;
    if (due) return day;
  }
}

/** The next recess to start after this day. */
export function nextRecess<W extends ScheduleWindow>(
  after: string,
  windows: readonly W[],
): W | null {
  return (
    windows
      .filter((w) => w.startDate > after && isRecess(w))
      .sort((a, b) => a.startDate.localeCompare(b.startDate))[0] ?? null
  );
}
