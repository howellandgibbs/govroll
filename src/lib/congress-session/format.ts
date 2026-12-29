/**
 * Eastern time, the clock Congress runs on: reading the floor pages' times,
 * which come without a zone, and writing times and days for the status line.
 */

const EASTERN_CLOCK = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
});

/** The moment it's this time ("15:00") in Washington on this day. */
export function easternTime(day: string, time: string): Date {
  const daylight = new Date(`${day}T${time}:00-04:00`);
  return EASTERN_CLOCK.format(daylight) === time
    ? daylight
    : new Date(`${day}T${time}:00-05:00`);
}

/** "3:00 p.m." in US Eastern time — matches the style the Senate PAIL uses,
 *  so detail strings ("Convened at 3:00 p.m. ET") and transition labels
 *  ("Convenes at 3:00 p.m. ET") render identically across modules. */
export function formatEtTime(d: Date): string {
  const raw = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d);
  return raw.replace(/\b([AP])M\b/, (_, c: string) => `${c.toLowerCase()}.m.`);
}

/** "Mon, Jan 11" for a calendar day ("2027-01-11"). */
export function formatDay(day: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(`${day}T00:00:00Z`));
}
