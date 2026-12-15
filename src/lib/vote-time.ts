const ET_FIELDS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});

const MS_PER_HOUR = 3_600_000;

/**
 * The moment a roll call was cast, for measuring how long ago it was.
 *
 * RepresentativeVote.votedAt isn't one: it holds US Eastern wall-clock time in
 * UTC fields (19:07 in Washington is stored as 19:07Z; see
 * ParsedRollCall.votedAt), which is four or five hours early. Voteview gives
 * only the day, stored as midnight, so a midnight vote counts from the end of
 * its day: late by up to a day, never early.
 */
export function voteCastAt(votedAt: Date): Date {
  const dayOnly = votedAt.getTime() % (24 * MS_PER_HOUR) === 0;
  const wallClock = votedAt.getTime() + (dayOnly ? 24 * MS_PER_HOUR : 0);
  // Eastern is UTC-5 or UTC-4; see what the clock reads there at UTC-5 and
  // correct by the difference.
  const guess = wallClock + 5 * MS_PER_HOUR;
  const part = Object.fromEntries(
    ET_FIELDS.formatToParts(guess).map((p) => [p.type, Number(p.value)]),
  );
  const reads = Date.UTC(
    part.year,
    part.month - 1,
    part.day,
    part.hour,
    part.minute,
    part.second,
  );
  return new Date(guess - (reads - wallClock));
}
