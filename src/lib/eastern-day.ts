const EASTERN_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The date in Washington at a given moment, "YYYY-MM-DD". Congress keeps US
 *  Eastern time, so this is the day its calendars and deadlines mean. */
export function easternDay(moment: Date): string {
  return EASTERN_DAY.format(moment);
}
