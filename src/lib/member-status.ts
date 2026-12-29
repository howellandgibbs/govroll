/**
 * Who is in Congress now, and who has left.
 *
 * Representative.chamber names the seat a member holds. When somebody leaves,
 * their row stays, because their votes hang off it, and the value changes to a
 * former one. Queries that ask for sitting senators or representatives then
 * leave them out without having to know about departures.
 *
 * One row predates this and has neither: JD Vance, stored as "vice president"
 * from when he left the Senate.
 */
export type Seat = "senator" | "representative";

export const SITTING_CHAMBERS: readonly Seat[] = ["senator", "representative"];

export const FORMER_CHAMBER: Record<Seat, string> = {
  senator: "former_senator",
  representative: "former_representative",
};

export function isSittingMember(chamber: string | null | undefined): boolean {
  return chamber === "senator" || chamber === "representative";
}

export function isFormerMember(chamber: string | null | undefined): boolean {
  return chamber?.startsWith("former_") ?? false;
}

/** The seat a member holds, or held last. Null for anything else. */
export function seatOf(chamber: string | null | undefined): Seat | null {
  if (chamber === "senator" || chamber === "former_senator") return "senator";
  if (chamber === "representative" || chamber === "former_representative") {
    return "representative";
  }
  return null;
}

/** "Sen.", "Rep.", "Former Sen.", "Former Rep.", or "" when it isn't known. */
export function memberTitle(chamber: string | null | undefined): string {
  const seat = seatOf(chamber);
  if (!seat) return "";
  const title = seat === "senator" ? "Sen." : "Rep.";
  return isFormerMember(chamber) ? `Former ${title}` : title;
}
