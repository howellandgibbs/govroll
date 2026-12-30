import { describe, it, expect } from "vitest";
import {
  chamberLabel,
  memberName,
  seatLabel,
  termLine,
  vacantSeats,
} from "./representative-utils";

describe("memberName", () => {
  it("uses the name a member goes by", () => {
    expect(
      memberName({
        firstName: "Alejandro",
        lastName: "Padilla",
        nickname: "Alex",
        officialName: "Alex Padilla",
      }),
    ).toBe("Alex Padilla");
    // The official name keeps the legal one here.
    expect(
      memberName({
        firstName: "Margaret",
        lastName: "Hassan",
        nickname: "Maggie",
        officialName: "Margaret Wood Hassan",
      }),
    ).toBe("Maggie Hassan");
  });

  it("uses the official name of everybody else", () => {
    expect(
      memberName({
        firstName: "J.",
        lastName: "Hill",
        nickname: null,
        officialName: "J. French Hill",
      }),
    ).toBe("J. French Hill");
  });

  it("uses first and last name where neither is stored or sent", () => {
    const member = { firstName: "Bernard", lastName: "Sanders" };
    expect(memberName(member)).toBe("Bernard Sanders");
    expect(memberName({ ...member, nickname: null, officialName: null })).toBe(
      "Bernard Sanders",
    );
  });
});

describe("chamberLabel", () => {
  it("names the seat, sitting or former", () => {
    expect(chamberLabel("senator", "SC")).toBe("U.S. Senator");
    expect(chamberLabel("representative", "GA")).toBe("U.S. Representative");
    expect(chamberLabel("former_senator", "SC")).toBe("Former U.S. Senator");
    expect(chamberLabel("former_representative", "GA")).toBe(
      "Former U.S. Representative",
    );
  });

  it("uses the House's own names for members from places that aren't states", () => {
    expect(chamberLabel("representative", "DC")).toBe("Delegate");
    expect(chamberLabel("representative", "GU")).toBe("Delegate");
    expect(chamberLabel("representative", "PR")).toBe("Resident Commissioner");
    expect(chamberLabel("former_representative", "DC")).toBe("Former Delegate");
  });
});

describe("seatLabel", () => {
  it("gives a sitting member's seat by its code", () => {
    expect(seatLabel({ chamber: "senator", state: "SC", district: null })).toBe(
      "U.S. Senator, SC",
    );
    expect(
      seatLabel({ chamber: "representative", state: "CA", district: "14" }),
    ).toBe("U.S. Representative, CA-14");
  });

  it("says plainly that somebody has left, and what they represented", () => {
    // Lindsey Graham, David Scott, Tony Gonzales, Eleanor Holmes Norton.
    expect(
      seatLabel({ chamber: "former_senator", state: "SC", district: null }),
    ).toBe("Former U.S. Senator for South Carolina");
    expect(
      seatLabel({
        chamber: "former_representative",
        state: "GA",
        district: "13",
      }),
    ).toBe("Former U.S. Representative for the 13th district of Georgia");
    expect(
      seatLabel({
        chamber: "former_representative",
        state: "TX",
        district: "23",
      }),
    ).toBe("Former U.S. Representative for the 23rd district of Texas");
    expect(
      seatLabel({
        chamber: "former_representative",
        state: "DC",
        district: "At Large",
      }),
    ).toBe("Former Delegate for the District of Columbia");
  });

  it("copes with the one row that has no seat and no state", () => {
    expect(
      seatLabel({ chamber: "vice president", state: "", district: null }),
    ).toBe("vice president");
  });
});

describe("termLine", () => {
  const line = (chamber: string, termEnd: string | null, today: string) =>
    termLine({ chamber, termEnd }, new Date(today));

  it("gives a state's two senators different election years", () => {
    // New York: Schumer and Gillibrand sit in different election classes.
    const today = "2026-06-04T12:00:00Z";
    expect(line("senator", "2029-01-03", today)).toBe(
      "Next election in November 2028",
    );
    expect(line("senator", "2031-01-03", today)).toBe(
      "Next election in November 2030",
    );
  });

  it("puts the House and a third of the Senate up the same year", () => {
    const today = "2026-06-04T12:00:00Z";
    expect(line("representative", "2027-01-03", today)).toBe(
      "Next election in November 2026",
    );
    expect(line("senator", "2027-01-03", today)).toBe(
      "Next election in November 2026",
    );
  });

  it("gives the end of the term once the election is over", () => {
    // Of the members whose term ends on Jan 3 2027, some were re-elected and
    // some, like John Cornyn, are leaving. We can't tell which is which, so
    // none of them has a "next election" that we know of.
    const expected = "Current term ends January 3, 2027";
    expect(line("senator", "2027-01-03", "2026-12-28T17:00:00Z")).toBe(
      expected,
    );
    expect(line("representative", "2027-01-03", "2026-12-28T17:00:00Z")).toBe(
      expected,
    );
    expect(line("senator", "2029-01-03", "2026-12-28T17:00:00Z")).toBe(
      "Next election in November 2028",
    );
  });

  it("changes over the day after the polls close", () => {
    // Election day is Nov 3 in 2026 and Nov 7 in 2028.
    expect(line("representative", "2027-01-03", "2026-11-03T23:00:00Z")).toBe(
      "Next election in November 2026",
    );
    expect(line("representative", "2027-01-03", "2026-11-04T12:00:00Z")).toBe(
      "Current term ends January 3, 2027",
    );
    expect(line("representative", "2029-01-03", "2028-11-07T23:00:00Z")).toBe(
      "Next election in November 2028",
    );
    expect(line("representative", "2029-01-03", "2028-11-08T12:00:00Z")).toBe(
      "Current term ends January 3, 2029",
    );
  });

  it("says nothing once the term is over and the roster hasn't caught up", () => {
    // The roster we copy follows a new Congress by some hours, so on the
    // afternoon of Jan 3 2027 every House row still has the old term.
    expect(line("representative", "2027-01-03", "2027-01-03T20:00:00Z")).toBe(
      "Current term ends January 3, 2027",
    );
    expect(line("representative", "2027-01-03", "2027-01-04T06:00:00Z")).toBe(
      null,
    );
    expect(line("representative", "2029-01-03", "2027-01-04T12:00:00Z")).toBe(
      "Next election in November 2028",
    );
  });

  it("handles an appointment that runs until a November election", () => {
    expect(line("senator", "2026-11-03", "2026-06-04T12:00:00Z")).toBe(
      "Next election in November 2026",
    );
  });

  it("says nothing when the end of the term isn't known", () => {
    const today = "2026-06-04T12:00:00Z";
    expect(line("senator", null, today)).toBe(null);
    expect(line("representative", null, today)).toBe(null);
  });

  it("says when somebody left, if we know", () => {
    const today = "2026-12-28T17:00:00Z";
    expect(line("former_senator", "2026-07-11", today)).toBe(
      "Served until July 11, 2026",
    );
    expect(line("former_representative", null, today)).toBe(null);
    // Left early, and the day isn't recorded: the term they were elected to
    // has years to run.
    expect(line("former_senator", "2031-01-03", today)).toBe(null);
  });

  it("says nothing about somebody who holds no seat", () => {
    expect(line("vice president", "2029-01-03", "2026-12-28T17:00:00Z")).toBe(
      null,
    );
  });

  it("reads a Date the same as an ISO string", () => {
    const now = new Date("2026-12-28T17:00:00Z");
    expect(
      termLine({ chamber: "senator", termEnd: new Date("2027-01-03") }, now),
    ).toBe("Current term ends January 3, 2027");
  });
});

describe("vacantSeats", () => {
  const senator = { chamber: "senator" };
  const representative = { chamber: "representative" };

  it("finds nothing when all three seats are held", () => {
    expect(vacantSeats("CA", "14", [senator, senator, representative])).toEqual(
      [],
    );
  });

  it("names a House district nobody holds", () => {
    // Los Angeles, after Jimmy Gomez resigned on Dec 3 2026.
    expect(vacantSeats("CA", "34", [senator, senator])).toEqual([
      { chamber: "representative", state: "CA", district: "34" },
    ]);
    expect(vacantSeats("VT", null, [senator, senator])).toEqual([
      { chamber: "representative", state: "VT", district: null },
    ]);
  });

  it("counts the senators a state is short of", () => {
    expect(vacantSeats("OH", "3", [senator, representative])).toEqual([
      { chamber: "senator", state: "OH", district: null },
    ]);
    expect(vacantSeats("OH", "3", [representative])).toHaveLength(2);
  });

  it("doesn't expect senators where there are none", () => {
    expect(vacantSeats("DC", null, [representative])).toEqual([]);
    expect(vacantSeats("PR", null, [])).toEqual([
      { chamber: "representative", state: "PR", district: null },
    ]);
  });

  it("claims nothing when the response doesn't say where the address is", () => {
    expect(vacantSeats(undefined, undefined, [])).toEqual([]);
  });
});
