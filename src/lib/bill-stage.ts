import {
  originChamber,
  otherChamber,
  statusFromHistory,
  type BillEvent,
  type Chamber,
  type FailureKind,
} from "./bill-events";
import {
  getJourneySteps,
  getStatusExplanation,
  hasPassedCongress,
  isConcurrentResolution,
  isConstitutionalAmendment,
  isSimpleResolution,
  lastDayToSign,
  RATIFICATION,
  type JourneyStep,
  type Measure,
  type StatusFacts,
} from "./bill-helpers";
import { easternDay } from "./eastern-day";
import {
  deathAtCongressEnd,
  stoppedByCongressEnd,
  type DeathReason,
  type MomentumTier,
} from "./momentum";
import {
  checkStoredStatus,
  isDefeat,
  showsDefeat,
} from "./reconcile-bill-status";

export interface BillStage {
  /** The stored status, corrected by the action log. */
  status: string;
  /** The stops made so far with their dates, then what comes next. */
  steps: JourneyStep[];
  explanation: { headline: string; detail: string };
  /** The day its Congress ended, if that's what stopped it. */
  endedOn: Date | null;
}

interface StoredAction {
  actionDate: Date;
  chamber: string | null;
  text: string;
  actionType: string | null;
}

interface StoredVersion {
  versionCode: string;
  changeSummary: string | null;
  isSubstantive: boolean;
}

/**
 * Where a bill stands, for its page.
 *
 * Everything here comes from the stored action log, through the same reader
 * the status job uses. So the timeline can't contradict the status, and a page
 * is right even while its stored status waits for the job to catch up.
 */
export function getBillStage(
  bill: Measure & {
    currentStatus: string;
    congressNumber: number | null;
    latestActionDate: Date | null;
  },
  actions: readonly StoredAction[],
  versions: readonly StoredVersion[],
  now: Date = new Date(),
): BillStage {
  const { billType } = bill;
  const { history, corrected } = checkStoredStatus(bill, actions);
  const status = corrected ?? bill.currentStatus;
  const endedOn = awaitsStates(bill, status)
    ? null
    : stoppedByCongressEnd(status, bill.congressNumber, now);
  const presentedOn =
    history.events.filter((e) => e.kind === "presented").at(-1)?.date ?? null;
  const overdue =
    awaitsPresident(bill, status) &&
    presentedOn !== null &&
    easternDay(now) > lastDayToSign(presentedOn);

  return {
    status,
    endedOn,
    steps: explainedBy(billType, status, history.events)
      ? [
          ...pastStops(bill, status, history.events, versions),
          ...(endedOn
            ? congressEnded(status, endedOn)
            : nextStops(bill, status, history.events, overdue)),
        ]
      : undatedSteps(bill, status, endedOn),
    explanation: getStatusExplanation(bill, status, {
      ...statusFacts(status, history.events, endedOn),
      presentedOn: actions.length > 0 ? presentedOn : undefined,
      overdue,
    }),
  };
}

/** A stop on the route, where there's no room to name it. */
export type RouteDot = "cleared" | "current" | "ahead" | "dead";

/**
 * A bill's fixed route as dots, for the image a shared link shows. Empty when
 * we can't say how far it got.
 *
 * Once a bill has stopped, nothing is current: the stops it made are cleared
 * and the rest are dead.
 */
export function routeDots(
  measure: Measure,
  { status, steps, endedOn }: Omit<BillStage, "explanation">,
): RouteDot[] {
  const made = steps.filter((s) => s.status === "completed");
  if (status === "introduced") {
    // Older bills we have no log for are all stored as introduced, and some of
    // them passed a chamber.
    if (endedOn && !made.some((s) => s.date)) return [];
    // A committee's report is in the log, but not in the stored status.
    if (made.some((s) => s.label === REPORTED)) status = "reported";
  }

  const route = getJourneySteps(measure, status);
  const stopped = endedOn !== null || route.some((s) => s.status === "failed");
  return route.map((stop, i) => {
    const last = i === route.length - 1;
    switch (stop.status) {
      case "completed":
        return "cleared";
      case "current":
        if (!stopped) return "current";
        // The President's desk and the last stop take more than getting there.
        return last || awaitsPresident(measure, status) ? "dead" : "cleared";
      case "failed":
        // Both chambers had passed it before one turned down the changes.
        return status === "prov_kill_pingpongfail" && !last
          ? "cleared"
          : "dead";
      case "upcoming":
        return stopped ? "dead" : "ahead";
    }
  });
}

/**
 * The momentum to show beside that, which decides the "Dead" label and the
 * banner under the title.
 *
 * The stored one was worked out from the stored status. Where the action log
 * has corrected that status, or the bill's Congress has ended since, it would
 * argue with the timeline. So would one that calls a law dead, from before we
 * knew the bill had become one, or one that says a measure a chamber voted down
 * may still move, or died only when its Congress ended. An amendment that's with
 * the states isn't waiting for Congress, so its silence says nothing.
 */
export function momentumToShow(
  bill: Measure & {
    currentStatus: string;
    momentumTier: string | null;
    deathReason: string | null;
  },
  { status, endedOn }: Pick<BillStage, "status" | "endedOn">,
): { tier: MomentumTier | null; deathReason: DeathReason } {
  if (status.startsWith("fail_") || awaitsStates(bill, status)) {
    return { tier: null, deathReason: null };
  }
  if (endedOn) return { tier: "DEAD", deathReason: deathAtCongressEnd(status) };
  if (status.startsWith("enacted_") || status !== bill.currentStatus) {
    return { tier: null, deathReason: null };
  }
  return {
    tier: bill.momentumTier as MomentumTier | null,
    deathReason: bill.deathReason as DeathReason,
  };
}

/** Both chambers have agreed on it, and it isn't law yet. */
function awaitsPresident(measure: Measure, status: string): boolean {
  return hasPassedCongress(status) && !isConstitutionalAmendment(measure);
}

/** Both chambers have proposed it to the states, whose time to ratify it doesn't
 *  end with the Congress. */
function awaitsStates(measure: Measure, status: string): boolean {
  return hasPassedCongress(status) && isConstitutionalAmendment(measure);
}

/** False when the log is missing whatever put the bill at this status, as for
 *  a law whose stored actions stop at its introduction. */
function explainedBy(
  billType: string,
  status: string,
  events: readonly BillEvent[],
): boolean {
  if (events.length === 0) return false;
  const derived = statusFromHistory(billType, events);
  const early = (s: string) => s === "introduced" || s === "reported";
  return (
    derived === status || (early(derived) && early(status)) || isDefeat(status)
  );
}

function statusFacts(
  status: string,
  events: readonly BillEvent[],
  endedOn: Date | null,
): StatusFacts {
  const setback = setbackFor(status, events);
  return {
    ended: endedOn !== null,
    conferenceAskedBy: openConference(events) ?? undefined,
    rejectedBy: setback?.kind === "rejected" ? setback.chamber : undefined,
    setAside:
      setback?.kind === "failed" &&
      (setback.how === "tabled" || setback.how === "postponed")
        ? setback.how
        : undefined,
  };
}

/** The event that stopped the bill, when its status is a defeat. */
function setbackFor(
  status: string,
  events: readonly BillEvent[],
): BillEvent | null {
  if (!isDefeat(status)) return null;
  return events.filter((e) => showsDefeat(status, e)).at(-1) ?? null;
}

/** The chamber that has asked for a conference, if nothing has come of it. */
function openConference(events: readonly BillEvent[]): Chamber | null {
  const last = events
    .filter(
      (e) =>
        e.kind === "passed" ||
        e.kind === "amended" ||
        e.kind === "accepted" ||
        e.kind === "rejected" ||
        e.kind === "conference" ||
        e.kind === "conference_agreed",
    )
    .at(-1);
  return last?.kind === "conference" ? last.chamber : null;
}

// ─── Stops the bill has made ────────────────────────────────────────

interface Stop {
  event: BillEvent;
  label: string;
  description: string;
  detail?: string;
}

const REPORTED = "Reported by Committee";

const FAILED_STOP: Record<FailureKind, (c: Chamber) => [string, string]> = {
  vote: (c) => [`Failed in ${c}`, `The ${c} voted it down`],
  suspension: () => [
    "Fast-track vote failed",
    "It needed two-thirds of the House and fell short",
  ],
  tabled: (c) => [`Tabled in ${c}`, `The ${c} set it aside`],
  postponed: (c) => [`Set aside in ${c}`, `The ${c} postponed it indefinitely`],
  cloture: () => ["Blocked in Senate", "The vote to end debate fell short"],
};

function failedStop(
  measure: Measure,
  how: FailureKind,
  chamber: Chamber,
): [string, string] {
  // An amendment needs two-thirds in any vote on it. Many that lost got a
  // majority, so they weren't voted down.
  if (
    isConstitutionalAmendment(measure) &&
    (how === "vote" || how === "suspension")
  ) {
    return [`${chamber} vote fell short`, "It needed two-thirds of the vote"];
  }
  return FAILED_STOP[how](chamber);
}

function pastStops(
  measure: Measure,
  status: string,
  events: readonly BillEvent[],
  versions: readonly StoredVersion[],
): JourneyStep[] {
  const origin = originChamber(measure.billType);
  const setback = setbackFor(status, events);
  const stops: Stop[] = [];

  for (const event of events) {
    const words = stopWords(measure, event, events, setback);
    if (words) {
      stops.push({ event, label: words[0], description: words[1] });
    }
  }
  attachChangeSummaries(stops, versions, origin);

  const steps = stops.map(
    ({ event, label, description, detail }): JourneyStep => ({
      label,
      description,
      status: event === setback ? "failed" : "completed",
      date: `${event.date}T00:00:00.000Z`,
      detail,
    }),
  );

  // A defeat GovTrack recorded that the log doesn't describe.
  if (isDefeat(status) && !setback) {
    steps.push({
      label: getStatusExplanation(measure, status).headline,
      description: "",
      status: "failed",
    });
  }
  return steps;
}

/** A stop's label and description, or null for an event that isn't one: a
 *  defeat the bill got past, or a step a later one makes redundant. */
function stopWords(
  measure: Measure,
  e: BillEvent,
  events: readonly BillEvent[],
  setback: BillEvent | null,
): [string, string] | null {
  const origin = originChamber(measure.billType);
  const has = (kind: BillEvent["kind"]) => events.some((x) => x.kind === kind);
  switch (e.kind) {
    case "introduced":
      return [`Introduced in ${origin}`, `Filed in the ${origin}`];
    case "reported":
      return [
        REPORTED,
        "A committee reviewed this bill and advanced it for full consideration",
      ];
    case "passed":
      // A chamber amending its own bill before passing it changes nothing for
      // the reader. The second chamber doing it means the first must agree.
      return e.amended && e.chamber !== origin
        ? [
            `Passed ${e.chamber} (with changes)`,
            `The ${e.chamber} passed an amended version`,
          ]
        : [`Passed ${e.chamber}`, `Approved by the ${e.chamber}`];
    case "failed":
      return e === setback ? failedStop(measure, e.how, e.chamber) : null;
    case "unblocked":
      return null;
    case "accepted":
      return [
        `${e.chamber} agreed to changes`,
        `The ${e.chamber} accepted the other chamber's version`,
      ];
    case "amended":
      return [
        `${e.chamber} made more changes`,
        `The ${e.chamber} sent it back with more changes`,
      ];
    case "rejected":
      return e === setback
        ? [
            `${e.chamber} rejected changes`,
            `The ${e.chamber} voted down the other chamber's version`,
          ]
        : null;
    case "conference":
      return openConference(events) === e.chamber
        ? [
            `${e.chamber} asked for a conference`,
            "A committee from both chambers would settle the differences",
          ]
        : null;
    case "conference_agreed":
      return [
        `${e.chamber} agreed to final version`,
        `The ${e.chamber} approved what the conference committee wrote`,
      ];
    case "presented":
      return has("law") || has("vetoed")
        ? null
        : ["Sent to the President", "For signature or veto"];
    case "vetoed":
      return e.pocket
        ? ["Pocket vetoed", "Congress adjourned before the President signed it"]
        : ["Vetoed", "Vetoed by the President"];
    case "override":
      if (!e.succeeded) {
        return e === setback
          ? [
              `${e.chamber} override failed`,
              `The ${e.chamber} fell short of the two-thirds it needed`,
            ]
          : null;
      }
      return has("law")
        ? null
        : [
            `${e.chamber} voted to override`,
            `The ${e.chamber} voted to override the veto`,
          ];
    case "law":
      if (e.how === "unsigned") {
        return ["Became Law unsigned", "Became law without a signature"];
      }
      return e.how === "override"
        ? ["Became Law over veto", "Congress overrode the veto"]
        : ["Signed into Law", "Signed by the President"];
    default:
      return null;
  }
}

/**
 * Hang each text version's AI-written change summary on the step that produced
 * the text. A version with no such step is left out: what happened to a bill
 * comes from the action log alone.
 */
function attachChangeSummaries(
  stops: Stop[],
  versions: readonly StoredVersion[],
  origin: Chamber,
): void {
  const last = (kind: BillEvent["kind"], chamber?: Chamber) =>
    stops
      .filter(
        ({ event }) =>
          event.kind === kind &&
          (!chamber || ("chamber" in event && event.chamber === chamber)),
      )
      .at(-1);

  for (const v of versions) {
    if (!v.isSubstantive || !v.changeSummary) continue;
    if (v.changeSummary === "Initial version of the bill as introduced.") {
      continue;
    }
    const code = v.versionCode.toLowerCase();
    const chamber: Chamber = code.endsWith("h") ? "House" : "Senate";
    let stop: Stop | undefined;
    switch (code) {
      case "rh":
      case "rs":
        stop = last("reported");
        break;
      case "eh":
      case "es":
      case "cph":
      case "cps":
        stop = last("passed", chamber);
        break;
      // One chamber's changes to a bill the other had passed.
      case "eah":
      case "eas":
        stop =
          last("amended", chamber) ??
          (chamber === origin ? undefined : last("passed", chamber));
        break;
      // The final text, as sent to the President.
      case "enr":
        stop =
          last("law") ??
          last("presented") ??
          last("accepted") ??
          last("passed", otherChamber(origin));
        break;
      default:
        break;
    }
    if (stop) stop.detail = v.changeSummary;
  }
}

// ─── What comes next ────────────────────────────────────────────────

function nextStops(
  measure: Measure,
  status: string,
  events: readonly BillEvent[],
  overdue: boolean,
): JourneyStep[] {
  const { billType } = measure;
  const origin = originChamber(billType);
  const next = currentStop(measure, status, events, overdue);
  if (!next) return [];

  const steps: JourneyStep[] = [
    { label: next[0], description: next[1], status: "current" },
  ];
  if (isSimpleResolution(billType)) {
    steps.push({
      label: `Passed ${origin}`,
      description: `Adopted by the ${origin}`,
      status: "upcoming",
    });
  } else if (isConstitutionalAmendment(measure)) {
    if (!awaitsStates(measure, status)) {
      steps.push({ ...RATIFICATION, status: "upcoming" });
    }
  } else if (!isConcurrentResolution(billType) && !overdue) {
    steps.push({
      label: "Become Law",
      description: "Once the President signs it",
      status: "upcoming",
    });
  }
  return steps;
}

/** What the bill is waiting for, or null if it isn't waiting. */
function currentStop(
  measure: Measure,
  status: string,
  events: readonly BillEvent[],
  overdue: boolean,
): [string, string] | null {
  const origin = originChamber(measure.billType);
  const bar = isConstitutionalAmendment(measure)
    ? ", where it needs two-thirds"
    : "";
  if (status === "introduced" || status === "reported") {
    return [`${origin} vote`, `Awaiting a vote in the ${origin}${bar}`];
  }
  if (status.startsWith("pass_over_")) {
    const chamber = status === "pass_over_house" ? "Senate" : "House";
    return [
      `${chamber} consideration`,
      `Being considered by the ${chamber}${bar}`,
    ];
  }
  if (status.startsWith("pass_back_")) {
    if (openConference(events)) {
      return ["Conference", "Settling the differences between the versions"];
    }
    const last = status === "pass_back_house" ? "House" : "Senate";
    return [
      `${otherChamber(last)} vote on changes`,
      `The ${otherChamber(last)} must vote on the ${last}'s amended version`,
    ];
  }
  if (awaitsStates(measure, status)) {
    return [RATIFICATION.label, RATIFICATION.description];
  }
  if (awaitsPresident(measure, status)) {
    if (overdue) {
      return [
        "President's decision",
        "The deadline has passed; we don't have the outcome yet",
      ];
    }
    return [
      "Presidential signature",
      events.some((e) => e.kind === "presented")
        ? "Awaiting the President's signature"
        : "Goes to the President next",
    ];
  }
  return null;
}

/** The end of the line for a bill its Congress left unfinished. One that was
 *  voted down or vetoed had already stopped. */
function congressEnded(status: string, endedOn: Date): JourneyStep[] {
  if (isDefeat(status)) return [];
  return [
    {
      label: "Congress ended",
      description: "Bills don't carry over to the next Congress",
      status: "failed",
      date: endedOn.toISOString(),
    },
  ];
}

/** The fixed route, without dates, for a bill whose log we don't have. */
function undatedSteps(
  measure: Measure,
  status: string,
  endedOn: Date | null,
): JourneyStep[] {
  const steps = getJourneySteps(measure, status);
  if (!endedOn || isDefeat(status)) return steps;
  // The gold node marks the last stop cleared, except at the President's desk,
  // which is where the bill stopped.
  const waiting = awaitsPresident(measure, status);
  return [
    ...steps
      .filter(
        (s) => s.status === "completed" || (s.status === "current" && !waiting),
      )
      .map((s): JourneyStep => ({ ...s, status: "completed" })),
    ...congressEnded(status, endedOn),
  ];
}
