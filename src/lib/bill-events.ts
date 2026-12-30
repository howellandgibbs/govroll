/**
 * What actually happened to a bill, read out of Congress.gov's action log.
 *
 * The log is a list of sentences, and most of them sound alike: "agreed to" is
 * how the House passes a resolution, tables one, orders a vote, and lets a
 * member add an earlier bill's sponsors. Reading it loosely is what put a
 * dated "Passed House" step on impeachment resolutions the House had voted to
 * table. This is the one place that decides what a sentence means. The status
 * job (reconcile-bill-status) and the timeline on the bill page (bill-stage)
 * both work from the events it returns, so they can't disagree.
 *
 * Every pattern was checked in Dec 2026 against the official codes on all
 * 21,053 bills of the 119th Congress. The codes themselves aren't used because
 * we don't store them.
 *
 * Milestones usually appear twice: once from the chamber's clerk ("On passage
 * Passed by the Yeas and Nays: …") and once from the Library of Congress
 * ("Passed/agreed to in House: On passage Passed …"), whose rows carry no
 * chamber, so it's read from the text. The two are merged here.
 */

export type Chamber = "House" | "Senate";

/** One row of the log, as fetchBillActions returns it. BillAction rows call
 *  the type `actionType`; {@link storedActionRows} converts them. */
export interface ActionRow {
  /** YYYY-MM-DD, or that day at midnight UTC. */
  actionDate: string | Date;
  text: string;
  type: string | null;
  chamber: string | null;
}

export type FailureKind =
  /** Voted down. */
  | "vote"
  /** Fell short of the two-thirds the House's fast track needs. */
  | "suspension"
  /** Tabled, which ends a measure without a vote on its substance. */
  | "tabled"
  /** Postponed indefinitely, which does the same. */
  | "postponed"
  /** The Senate wouldn't end debate. */
  | "cloture";

type LawKind = "signed" | "unsigned" | "override";

export type BillEvent = { date: string } & (
  | { kind: "introduced" }
  | { kind: "reported" }
  /** `amended` matters once the other chamber has passed it: the text changed,
   *  so that chamber has to agree again. */
  | { kind: "passed"; chamber: Chamber; amended: boolean }
  | { kind: "failed"; chamber: Chamber; how: FailureKind }
  /** The Senate did take up a measure it had blocked. */
  | { kind: "unblocked" }
  /** Took the other chamber's version as it stood, so both have now agreed. */
  | { kind: "accepted"; chamber: Chamber }
  /** Sent the other chamber's version back with more changes. */
  | { kind: "amended"; chamber: Chamber }
  /** Voted against the other chamber's version. */
  | { kind: "rejected"; chamber: Chamber }
  /** Asked to settle the differences in a conference committee. */
  | { kind: "conference"; chamber: Chamber }
  /** Agreed to what the conference committee wrote. */
  | { kind: "conference_agreed"; chamber: Chamber }
  | { kind: "presented" }
  | { kind: "vetoed"; pocket: boolean }
  | { kind: "override"; chamber: Chamber; succeeded: boolean }
  | { kind: "law"; how: LawKind }
);

export interface BillHistory {
  /** Oldest first. */
  events: BillEvent[];
  /**
   * The log reaches back to the bill's introduction. Congress.gov lists the
   * newest actions first and a failed page ends the list early, so without the
   * introduction we may be missing a milestone, and must not conclude that
   * something never happened.
   */
  complete: boolean;
}

export function storedActionRows(
  rows: readonly {
    actionDate: string | Date;
    text: string;
    actionType: string | null;
    chamber: string | null;
  }[],
): ActionRow[] {
  return rows.map((r) => ({
    actionDate: r.actionDate,
    text: r.text,
    type: r.actionType,
    chamber: r.chamber,
  }));
}

export function originChamber(billType: string): Chamber {
  return billType.startsWith("house") ? "House" : "Senate";
}

export function otherChamber(chamber: Chamber): Chamber {
  return chamber === "House" ? "Senate" : "House";
}

// Same-day events happened in this order. The log gives days, not times.
const ORDER: Record<BillEvent["kind"], number> = {
  introduced: 0,
  reported: 1,
  failed: 2,
  unblocked: 3,
  passed: 4,
  conference: 5,
  amended: 6,
  rejected: 7,
  conference_agreed: 8,
  accepted: 9,
  presented: 10,
  vetoed: 11,
  override: 12,
  law: 13,
};

/** Read a bill's action log, in any order, into its milestones. */
export function readBillHistory(
  billType: string,
  actions: readonly ActionRow[],
): BillHistory {
  const origin = originChamber(billType);
  const rows = actions
    .filter((a) => a.text && a.actionDate)
    .map((a) => ({ ...a, date: dayOf(a.actionDate) }));

  const found = new Map<string, BillEvent>();
  const add = (e: BillEvent) => {
    const chamber = "chamber" in e ? e.chamber : "";
    const detail =
      e.kind === "failed" ? e.how : e.kind === "override" ? e.succeeded : "";
    const key = `${e.kind}|${chamber}|${e.date}|${detail}`;
    const twin = found.get(key);
    if (twin?.kind === "passed" && e.kind === "passed") {
      twin.amended ||= e.amended;
    } else if (!twin) {
      found.set(key, e);
    }
  };

  let introduced: string | null = null;
  let complete = false;
  let firstReported: string | null = null;
  let lawDate: string | null = null;
  let lawHow: LawKind | null = null;
  let vetoDate: string | null = null;
  let pocket = false;
  const amendedMessages: { chamber: Chamber; date: string }[] = [];

  for (const row of rows) {
    const { date, text } = row;

    const isIntro = INTRODUCED.test(text);
    if (isIntro) complete = true;
    if (isIntro || row.type === "IntroReferral") {
      if (!introduced || date < introduced) introduced = date;
    }

    // Laws and vetoes come as several rows for one event; the details are
    // gathered here and added once below.
    if (row.type === "BecameLaw" || BECAME_LAW.test(text)) {
      if (!lawDate || date < lawDate) lawDate = date;
    }
    if (/\bsent to archivist\b.*\bunsigned\b/i.test(text)) {
      lawHow = "unsigned";
      if (!lawDate || date < lawDate) lawDate = date;
      continue;
    }
    if (/\bsigned by (?:the )?president\b/i.test(text)) {
      lawHow ??= "signed";
      if (!lawDate || date < lawDate) lawDate = date;
      continue;
    }
    if (/\bpresented to (?:the )?president\b/i.test(text)) {
      add({ kind: "presented", date });
      continue;
    }
    const override = overrideVote(text);
    if (override) {
      add({ kind: "override", date, ...override });
      continue;
    }
    if (/\bvetoed by (?:the )?president\b/i.test(text)) {
      if (!vetoDate || date < vetoDate) vetoDate = date;
      if (/\bpocket vetoed\b/i.test(text)) pocket = true;
      continue;
    }

    const exchange = exchangeStep(row);
    if (exchange) {
      add({ ...exchange, date });
      continue;
    }

    const passed = passageChamber(row);
    if (passed) {
      add({ kind: "passed", chamber: passed, amended: wasAmended(text), date });
      continue;
    }
    const failed = failure(row);
    if (failed) {
      add({ kind: "failed", date, ...failed });
      continue;
    }
    if (UNBLOCKED.test(text)) {
      add({ kind: "unblocked", date });
      continue;
    }

    const message = AMENDED_MESSAGE.exec(text);
    if (message) {
      amendedMessages.push({ chamber: normChamber(message[1]), date });
      continue;
    }

    if (
      row.type === "Committee" &&
      /reported/i.test(text) &&
      !/referred/i.test(text)
    ) {
      if (!firstReported || date < firstReported) firstReported = date;
    }
  }

  if (introduced) add({ kind: "introduced", date: introduced });
  if (firstReported) add({ kind: "reported", date: firstReported });
  if (vetoDate) add({ kind: "vetoed", date: vetoDate, pocket });

  const events = [...found.values()];

  if (lawDate) {
    const overridden = (["House", "Senate"] as const).every((c) =>
      events.some(
        (e) => e.kind === "override" && e.chamber === c && e.succeeded,
      ),
    );
    events.push({
      kind: "law",
      date: lawDate,
      how: lawHow ?? (overridden ? "override" : "signed"),
    });
  }

  // A vote on passage doesn't always say the text was amended (S. 1318's says
  // only "On passage Passed"); the message that follows does.
  for (const m of amendedMessages) {
    const passage = events
      .filter(
        (e) =>
          e.kind === "passed" && e.chamber === m.chamber && e.date <= m.date,
      )
      .sort(byDate)
      .at(-1);
    if (passage?.kind === "passed") passage.amended = true;
  }

  events.sort(
    (a, b) =>
      byDate(a, b) ||
      ORDER[a.kind] - ORDER[b.kind] ||
      // A chamber can only pass a bill the other has already passed, or its own.
      originFirst(a, b, origin),
  );
  return {
    // Nothing reaches the President without passing Congress. H.R. 2280's log
    // says it was presented on Dec 18 2026, though it never left committee.
    events:
      complete && !lawDate && !events.some((e) => e.kind === "passed")
        ? events.filter((e) => e.kind !== "presented")
        : events,
    complete,
  };
}

/**
 * The status a history adds up to, in the vocabulary the rest of the app uses
 * (GovTrack's; see getStatusPosition in bill-helpers).
 */
export function statusFromHistory(
  billType: string,
  events: readonly BillEvent[],
): string {
  const origin = originChamber(billType);
  const other = otherChamber(origin);
  const simple =
    billType === "house_resolution" || billType === "senate_resolution";
  const agreed = billType.endsWith("concurrent_resolution")
    ? "passed_concurrentres"
    : "passed_bill";
  const id = (c: Chamber) => c.toLowerCase();

  let status = "introduced";
  const passedBy = new Set<Chamber>();
  // Status to return to if the Senate takes up a bill it had blocked.
  let beforeBlock: string | null = null;
  const overrides = { tried: 0 };

  for (const e of events) {
    switch (e.kind) {
      case "reported":
        if (status === "introduced") status = "reported";
        break;

      case "passed":
        beforeBlock = null;
        passedBy.add(e.chamber);
        if (simple) {
          status = "passed_simpleres";
        } else if (e.chamber === origin) {
          status = `pass_over_${id(origin)}`;
        } else {
          // The other chamber can only pass what the first already has, even
          // if that step is missing from the log.
          passedBy.add(origin);
          status = e.amended ? `pass_back_${id(other)}` : agreed;
        }
        break;

      case "failed":
        // What a chamber already passed isn't undone by a later vote on it.
        if (passedBy.has(e.chamber)) break;
        if (e.how === "cloture") {
          // S. 2882 was voted down twice before the Senate refused to take it
          // up again. "Never came to a vote" would be false.
          if (status.startsWith("fail_")) break;
          beforeBlock ??= status;
          status = "prov_kill_cloturefailed";
        } else if (e.how === "suspension") {
          status = "prov_kill_suspensionfailed";
        } else if (e.chamber === origin) {
          status = `fail_originating_${id(origin)}`;
        } else if (e.how === "vote") {
          // The other chamber only setting it aside didn't vote it down.
          status = `fail_second_${id(other)}`;
        }
        break;

      case "unblocked":
        if (beforeBlock) status = beforeBlock;
        beforeBlock = null;
        break;

      case "amended":
        status = `pass_back_${id(e.chamber)}`;
        break;
      case "conference_agreed":
        // The first chamber's agreement leaves it with the other one.
        status = passedConference(events, otherChamber(e.chamber), e)
          ? agreed
          : `pass_back_${id(e.chamber)}`;
        break;
      case "rejected":
        status = "prov_kill_pingpongfail";
        break;
      case "accepted":
        status = agreed;
        break;

      case "presented":
        // Only a bill both chambers have agreed to is sent to the President.
        status = agreed;
        break;
      case "vetoed":
        status = e.pocket ? "vetoed_pocket" : "prov_kill_veto";
        break;
      case "override":
        if (!e.succeeded) {
          const stage = overrides.tried === 0 ? "originating" : "second";
          status = `vetoed_override_fail_${stage}_${id(e.chamber)}`;
        }
        overrides.tried++;
        break;
      case "law":
        status = LAW_STATUS[e.how];
        break;

      default:
        break;
    }
  }
  return status;
}

const LAW_STATUS: Record<LawKind, string> = {
  signed: "enacted_signed",
  unsigned: "enacted_tendayrule",
  override: "enacted_veto_override",
};

function passedConference(
  events: readonly BillEvent[],
  chamber: Chamber,
  before: BillEvent,
): boolean {
  return events
    .slice(0, events.indexOf(before))
    .some((e) => e.kind === "conference_agreed" && e.chamber === chamber);
}

// ─── Reading one sentence ───────────────────────────────────────────

// "Submitted" for resolutions; an appropriations bill has no sponsor's
// introduction at all, only the committee reporting "an original measure".
const INTRODUCED =
  /^(?:introduced|submitted) in (?:the )?(?:house|senate)\b|\boriginal measure\b/i;

// "Became Public Law No: 119-28."; before the 97th Congress, "Public law 93-44."
const BECAME_LAW =
  /\bbecame (?:public|private) law\b|^(?:public|private) law (?:no\.? ?:? ?)?\d/i;

// "House amendment to Senate bill" and "House amendments to Senate bill". A
// later message, "House amendment to Senate amendment to House bill", is part
// of an exchange that has rows of its own.
const AMENDED_MESSAGE =
  /^message on (house|senate) action received\b.*:\s*(?:house|senate) amendments? to (?:house|senate) (?:bill|joint resolution|concurrent resolution)\b/i;

const ORDINAL =
  "(?:(?:second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\\w+teenth|\\w+tieth) )?";
// A vote to end debate on the measure, or on taking it up. One on an amendment
// says nothing about the measure.
const CLOTURE = `^(?:upon reconsideration, (?:the )?)?${ORDINAL}cloture(?: motion)?(?=,| on the (?:motion to proceed to )?(?:the )?(?:measure|bill|resolution|joint resolution|[hs]\\.)|(?: on the motion to proceed)? (?:not )?invoked)[^.]*?`;
const BLOCKED = new RegExp(`${CLOTURE}\\bnot invoked in senate\\b`, "i");
const UNBLOCKED = new RegExp(
  `${CLOTURE}(?<!\\bnot )\\binvoked in senate\\b|^motion to proceed to (?:the )?consideration of (?:the )?measure agreed to in senate\\b`,
  "i",
);

/**
 * Which chamber passed or adopted the measure in this action, or null.
 *
 * Excludes the many procedural rows that also say "agreed to" or "passed":
 * motions to proceed, table, refer, recommit or reconsider, ordering the
 * previous question, "Rule H. Res. 1300 passed House" (the rule for the bill,
 * not the bill), and requests to be added as a sponsor.
 */
function passageChamber(a: {
  text: string;
  type: string | null;
  chamber: string | null;
}): Chamber | null {
  if (a.type !== "Floor") return null;
  const text = a.text;

  // The Library of Congress row for the passage itself.
  const marker = /\bPassed\/agreed to in (House|Senate)\b/i.exec(text);
  if (marker) return normChamber(marker[1]);

  // The chamber's own row. Anchored, because "Rule H. Res. 1300 passed House."
  // mentions another measure mid-sentence.
  const passed = /^(?:Measure )?Passed (?:the )?(House|Senate)\b/i.exec(text);
  if (passed) return normChamber(passed[1]);

  // Adopted by the terms of a rule, without its own vote: "Pursuant to the
  // provisions of H. Res. 672, H. Res. 668 is considered passed House."
  const deemed = /\bconsidered passed (?:the )?(House|Senate)\b/i.exec(text);
  if (deemed) return normChamber(deemed[1]);

  const resolution = /^(?:Resolution )?agreed to in (House|Senate)\b/i.exec(
    text,
  );
  if (resolution) return normChamber(resolution[1]);

  // Rows whose chamber is on the row rather than in the text.
  if (
    a.chamber &&
    (/\bOn passage\b[\s\S]*\bPassed\b/i.test(text) ||
      /\bmotion to suspend the rules and (?:pass|agree)[\s\S]*\bAgreed to\b/i.test(
        text,
      ) ||
      /\bread the third time, and passed\b/i.test(text) ||
      /\bOn agreeing to the resolution\b[\s\S]*\bAgreed to\b/i.test(text) ||
      /\bSubmitted in the (?:House|Senate), considered, and agreed to\b/i.test(
        text,
      ))
  ) {
    return normChamber(a.chamber);
  }
  return null;
}

/**
 * How a chamber turned the measure down in this action, or null.
 *
 * Excludes defeats of something other than the measure: "On motion to recommit
 * Failed" clears the way for passage, and motions to table an amendment, an
 * appeal or a point of order aren't about the bill.
 */
function failure(a: ActionRow): { chamber: Chamber; how: FailureKind } | null {
  if (a.type !== "Floor") return null;
  const text = a.text;

  if (BLOCKED.test(text)) return { chamber: "Senate", how: "cloture" };

  const marker =
    /\bFailed of (?:passage|adoption)(?:\/not agreed to)? in (House|Senate)\b/i.exec(
      text,
    );
  const suspension = /\bsuspend the rules\b/i.test(text);
  if (marker) {
    return {
      chamber: normChamber(marker[1]),
      how: suspension ? "suspension" : "vote",
    };
  }
  // How the Senate clears away its own resolution after passing the House's.
  const postponed = /^Indefinitely postponed by (House|Senate)\b/i.exec(text);
  if (postponed) {
    return { chamber: normChamber(postponed[1]), how: "postponed" };
  }
  if (a.chamber) {
    const chamber = normChamber(a.chamber);
    if (suspension && /\bmotion to suspend\b[\s\S]*\bFailed\b/.test(text)) {
      return { chamber, how: "suspension" };
    }
    if (
      /\bOn passage\b[\s\S]*\bFailed\b/.test(text) ||
      /\bOn agreeing to the resolution\b[\s\S]*\bFailed\b/.test(text)
    ) {
      return { chamber, how: "vote" };
    }
    if (
      /^On motion to table(?: the (?:measure|resolution|bill))? Agreed to\b/i.test(
        text,
      ) ||
      /^Laid on the table\b/i.test(text) ||
      /^Pursuant to the provisions of H\. ?Res\. ?\d+, H\. ?\w+\.? ?(?:Res\. ?)?\d+ is laid on the table\b/i.test(
        text,
      )
    ) {
      return { chamber, how: "tabled" };
    }
  }
  return null;
}

type ExchangeStep = {
  kind:
    | "accepted"
    | "amended"
    | "rejected"
    | "conference"
    | "conference_agreed";
  chamber: Chamber;
};

/**
 * A chamber's answer to the version the other one passed, or null.
 *
 * "On motion that the House agree to the Senate amendment Agreed to …" settles
 * it; "… with an amendment" sends it back; "… Failed by …" turns it down.
 */
function exchangeStep(a: ActionRow): ExchangeStep | null {
  const report =
    /^conference report agreed to in (house|senate)\b/i.exec(a.text) ??
    /^(house|senate) agreed to (?:the )?conference report\b/i.exec(a.text);
  if (report) {
    return { kind: "conference_agreed", chamber: normChamber(report[1]) };
  }
  const reportVote =
    /^On agreeing to the conference report\b[\s\S]*?\b(Agreed to|Failed)\b/.exec(
      a.text,
    );
  if (reportVote && a.chamber) {
    return {
      kind: reportVote[1] === "Failed" ? "rejected" : "conference_agreed",
      chamber: normChamber(a.chamber),
    };
  }

  const summary = /^Resolving differences -- (House|Senate) actions:\s*/i.exec(
    a.text,
  );
  const text = summary ? a.text.slice(summary[0].length) : a.text;
  const named = summary?.[1] ?? a.chamber;

  // "On motion that the House …", or in the 1980s "On motion to concur …". The
  // outcome is capitalised, which is how it's told apart from "agree to" in
  // the motion itself.
  const motion =
    /^On motion (?:that the House |to )([\s\S]*?),? (Agreed to|Failed)\b/.exec(
      text,
    );
  if (motion) {
    const [, what, outcome] = motion;
    if (!/\b(?:senate|house) amendments?\b/i.test(what)) return null;
    if (!named) return null;
    const chamber = normChamber(named);
    if (/\binstruct\b|\btable\b|\brefer\b|\bcommit\b/i.test(what)) return null;
    if (/\bdisagree to\b|\binsist\b/i.test(what)) {
      return outcome === "Failed" ? null : { kind: "conference", chamber };
    }
    if (!/\b(?:agree to|concur in|recede)\b/i.test(what)) return null;
    if (outcome === "Failed") return { kind: "rejected", chamber };
    return {
      kind: withChanges(what) ? "amended" : "accepted",
      chamber,
    };
  }

  const said =
    /^(House|Senate) (agreed|concurred|disagreed|receded|insisted)\b([^:]*)/i.exec(
      text,
    );
  if (said) {
    const chamber = normChamber(said[1]);
    const verb = said[2].toLowerCase();
    const rest = said[3];
    if (!/\bamendments?\b/i.test(rest)) return null;
    if (verb === "disagreed" || verb === "insisted") {
      return { kind: "conference", chamber };
    }
    return { kind: withChanges(rest) ? "amended" : "accepted", chamber };
  }
  return null;
}

/** "… the Senate amendment with an amendment", "with amendments". */
function withChanges(text: string): boolean {
  return /\bwith (?:an |further |\d+ )?amendments?\b/i.test(text);
}

/** "Passed Senate with an amendment …", "Passed House (Amended) by …". */
function wasAmended(text: string): boolean {
  return withChanges(text) || /\bamended\b/i.test(text);
}

function overrideVote(
  text: string,
): { chamber: Chamber; succeeded: boolean } | null {
  const passed = /^Passed (House|Senate) over veto\b/i.exec(text);
  if (passed) return { chamber: normChamber(passed[1]), succeeded: true };
  const failed = /^Failed of passage in (House|Senate) over veto\b/i.exec(text);
  if (failed) return { chamber: normChamber(failed[1]), succeeded: false };
  return null;
}

function normChamber(token: string): Chamber {
  return /house/i.test(token) ? "House" : "Senate";
}

function dayOf(date: string | Date): string {
  return typeof date === "string"
    ? date.slice(0, 10)
    : date.toISOString().slice(0, 10);
}

function byDate(a: BillEvent, b: BillEvent): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

function originFirst(a: BillEvent, b: BillEvent, origin: Chamber): number {
  const rank = (e: BillEvent) =>
    "chamber" in e && e.chamber === origin ? 0 : 1;
  return rank(a) - rank(b);
}
