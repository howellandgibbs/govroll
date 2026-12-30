"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useAddress } from "@/hooks/use-address";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import type { RepresentativeWithVote } from "@/types";
import { RepPhoto } from "@/components/representatives/rep-photo";
import { seatOf } from "@/lib/member-status";
import type { ChamberName, ChamberPassage } from "@/lib/passage-summary";
import { seatLabel } from "@/lib/representative-utils";
import {
  fetchRepsForBill,
  repsForBillQueryKey,
} from "@/lib/queries/representatives-client";
import { isYesVote, isNoVote, voteContextLabel } from "@/lib/votes";

const NO_VOTE_SENTINEL = "No vote recorded";

/**
 * Normalize congressional vote jargon to plain English.
 *
 * Wraps the shared chamber-mismatch logic (Senate "Yea"/"Nay" vs House
 * "Aye"/"No") but preserves passthrough for the synthetic display
 * sentinels this file emits ("Pending", "Not yet", "No vote on record",
 * "No recorded vote") so they render as written.
 */
function normalizeVote(vote: string): string {
  if (isYesVote(vote)) return "Yes";
  if (isNoVote(vote)) return "No";
  return vote;
}

/**
 * Vote chip grammar (docs/design/roll-call.md): the word is mandatory —
 * maya and flame differ only in hue, so colour alone never carries the
 * vote. YES = maya fill + ink text; NO = flame fill + ink text; absences
 * ("Not Voting", "No record", and the synthetic pending/no-vote-on-record
 * states) get a dashed hollow frame with ink-muted text. Flame is never
 * used for anything but "no".
 */
const CHIP_BASE =
  "inline-flex shrink-0 items-center px-2 py-1 text-[10.5px] font-bold tracking-[0.08em] uppercase";
const CHIP_DASHED = "border-[1.5px] border-dashed border-hollow text-ink-muted";

function voteChipClass(vote: string) {
  const v = normalizeVote(vote);
  if (v === "Yes") return "bg-vote-yea text-ink";
  if (v === "No") return "bg-vote-nay text-ink";
  return CHIP_DASHED;
}

/** Chip label. "No recorded vote" (no per-member vote exists at all)
 *  reads as the distinct "No record" — a different fact from a member
 *  being absent for a roll call that did happen. */
function voteChipLabel(vote: string): string {
  if (vote === NO_VOTE_SENTINEL || vote === "No recorded vote")
    return "No record";
  return normalizeVote(vote);
}

function chamberLabel(chamber: string | null): string {
  if (!chamber) return "";
  if (chamber === "house") return "House";
  if (chamber === "senate") return "Senate";
  return chamber.charAt(0).toUpperCase() + chamber.slice(1);
}

function repChamberKey(rep: RepresentativeWithVote): ChamberName | null {
  const seat = seatOf(rep.chamber);
  if (!seat) return null;
  return seat === "senator" ? "senate" : "house";
}

function formatMonthDay(iso: string | null): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      // Days are stored as midnight UTC, and vote times are Washington's,
      // written as if they were UTC.
      timeZone: "UTC",
    });
  } catch {
    return "";
  }
}

function cosponsorLabel(
  cosponsorship: RepresentativeWithVote["cosponsorship"],
): string | null {
  if (!cosponsorship) return null;
  if (cosponsorship.withdrawnAt) {
    return `Withdrew as cosponsor · ${formatMonthDay(cosponsorship.withdrawnAt)}`;
  }
  const date = formatMonthDay(cosponsorship.sponsoredAt);
  if (cosponsorship.isOriginal) {
    return date ? `Original cosponsor · ${date}` : "Original cosponsor";
  }
  return date ? `Cosponsored · ${date}` : "Cosponsored";
}

/**
 * Strongest engagement caption we can render under a rep's name. Sponsor
 * beats cosponsor — a rep who introduced the bill shouldn't read as
 * just one of many cosponsors.
 */
function repSignalCaption(
  rep: RepresentativeWithVote,
  isSponsor: boolean,
  introducedDate: string | null,
): string | null {
  if (isSponsor) {
    const date = formatMonthDay(introducedDate);
    return date ? `Sponsored this bill · ${date}` : "Sponsored this bill";
  }
  return cosponsorLabel(rep.cosponsorship);
}

/**
 * What goes under a rep's vote: what it was on, unless that was passage, and
 * the chamber, if it isn't the one they sit in now. Without it, a "Yes" to
 * setting a bill aside would read as a "Yes" to the bill.
 */
function voteCaption(rep: RepresentativeWithVote): string | null {
  if (rep.vote === NO_VOTE_SENTINEL) return null;
  const elsewhere = rep.voteChamber && rep.voteChamber !== repChamberKey(rep);
  return (
    [
      voteContextLabel(rep.voteCategory, rep.voteMotion),
      elsewhere && `in the ${chamberLabel(rep.voteChamber!)}`,
    ]
      .filter(Boolean)
      .join(", ") || null
  );
}

function RepCard({
  rep,
  displayVote,
  muted = false,
  isSponsor = false,
  introducedDate = null,
}: {
  rep: RepresentativeWithVote;
  displayVote: string;
  muted?: boolean;
  isSponsor?: boolean;
  introducedDate?: string | null;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const hasHistory = rep.voteHistory && rep.voteHistory.length > 1;
  const signalText = repSignalCaption(rep, isSponsor, introducedDate);
  const voteContext = voteCaption(rep);

  return (
    // Identical frame for every party — member cards get the sapphire
    // left border, never a party tint. In a narrow card the vote goes under the
    // name: beside it, a caption would leave the name no room.
    <div
      className={`bg-card border-l-sapphire @container border border-l-4 ${muted ? "opacity-60" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 p-3 @sm:flex-nowrap">
        <Link
          href={`/representatives/${rep.slug || rep.bioguideId}`}
          className="flex min-w-0 flex-1 items-center gap-3 transition-opacity hover:opacity-80"
        >
          <div
            className={`relative ${muted ? "h-11 w-9" : "h-14 w-11"} bg-muted flex-shrink-0 overflow-hidden rounded-md`}
          >
            <RepPhoto
              bioguideId={rep.bioguideId ?? null}
              firstName={rep.firstName}
              lastName={rep.lastName}
              imgClassName="object-[center_20%]"
              fallbackClassName="text-xs font-semibold"
            />
          </div>
          <div className="min-w-0 flex-1">
            <p
              className={`truncate font-semibold ${muted ? "text-sm" : "text-base"}`}
            >
              {rep.firstName} {rep.lastName}
            </p>
            <p className="text-muted-foreground text-xs">
              {rep.party.replace("Democratic", "Democrat")} · {rep.state}
              {rep.district ? `-${rep.district}` : ""}
            </p>
            {signalText && (
              <p className="text-sapphire-deep mt-0.5 truncate text-xs">
                {signalText}
              </p>
            )}
          </div>
        </Link>
        <div
          className={`flex basis-full items-center gap-2 ${muted ? "pl-12" : "pl-14"} @sm:basis-auto @sm:pl-0`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 @sm:flex-col @sm:items-end @sm:gap-0.5">
            <span
              className={`${CHIP_BASE} ${muted ? CHIP_DASHED : voteChipClass(displayVote)}`}
            >
              {voteChipLabel(displayVote)}
            </span>
            {voteContext && (
              <span className="text-muted-foreground text-xs leading-tight italic @sm:max-w-28 @sm:text-right">
                {voteContext}
              </span>
            )}
          </div>
          {hasHistory && (
            <button
              onClick={() => setShowHistory(!showHistory)}
              className="text-muted-foreground hover:text-foreground text-xs transition-colors"
              title="View vote history"
            >
              <svg
                className={`h-4 w-4 transition-transform ${showHistory ? "rotate-180" : ""}`}
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M19 9l-7 7-7-7"
                />
              </svg>
            </button>
          )}
        </div>
      </div>

      {hasHistory && showHistory && (
        <div className="px-3 pt-0 pb-3">
          <div className="space-y-1.5 border-t pt-2">
            <p className="text-muted-foreground text-xs font-medium">
              Vote History
            </p>
            {rep.voteHistory!.map((vh, i) => (
              <div
                key={i}
                className="flex items-center justify-between gap-3 text-xs"
              >
                <span className="text-muted-foreground tabular-nums">
                  {chamberLabel(vh.chamber)}
                  {vh.votedAt ? ` — ${formatMonthDay(vh.votedAt)}` : ""}
                  {vh.category !== undefined &&
                    `, ${voteContextLabel(vh.category, vh.motion) ?? "on passage"}`}
                </span>
                <span
                  className={`inline-flex shrink-0 items-center px-2 py-0.5 text-[10.5px] font-bold tracking-[0.08em] uppercase ${voteChipClass(vh.vote)}`}
                >
                  {voteChipLabel(vh.vote)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const HOW_CONGRESS_VOTES = "/about/how-congress-votes";
const NO_MEMBER_VOTES = "Govroll doesn’t have how each member voted.";

function Notice({
  headline,
  detail,
  learnMore,
}: {
  headline: string;
  detail?: string;
  learnMore?: string;
}) {
  return (
    <div className="bg-accent/20 rounded-lg border px-3 py-2.5 text-sm leading-relaxed">
      <p className="text-foreground">
        <span className="font-semibold">{headline}</span>
        {detail && <span className="text-muted-foreground"> {detail}</span>}
        {learnMore && (
          <span className="text-muted-foreground">
            {" "}
            <Link
              href={learnMore}
              className="hover:text-foreground underline underline-offset-2"
            >
              Learn more
            </Link>
            .
          </span>
        )}
      </p>
    </div>
  );
}

/** Both chambers passed it, and neither way leaves a record of how each member
 *  voted. */
function CombinedNotice({ house, senate }: Record<ChamberName, string>) {
  return (
    <Notice
      headline={
        house === senate
          ? `Both chambers agreed to this bill ${house}.`
          : `The House agreed to this bill ${house}, and the Senate ${senate}.`
      }
      detail="There’s no record of how each member voted."
      learnMore={HOW_CONGRESS_VOTES}
    />
  );
}

/** ", 214-212", or nothing when the log has no count. */
function countSuffix({ count }: ChamberPassage): string {
  return count ? `, ${count.yeas}-${count.nays}` : "";
}

/** How a chamber passed the bill, when that left no record of how each member
 *  voted. */
function unrecordedMethod(passage: ChamberPassage | undefined): string | null {
  if (passage?.status !== "passed_without_rollcall") return null;
  return methodPhrase(passage.how);
}

function methodPhrase(how: ChamberPassage["how"]): string | null {
  if (how === "voice") return "by voice vote";
  if (how === "consent") return "by unanimous consent";
  return null;
}

function PassedNotice({ passage }: { passage: ChamberPassage }) {
  const agreed = `The ${chamberLabel(passage.chamber)} agreed to this bill`;

  switch (passage.how) {
    case "voice":
      return (
        <Notice
          headline={`${agreed} ${unrecordedMethod(passage)}.`}
          detail="Members answer together, so there’s no record of how each one voted."
          learnMore={HOW_CONGRESS_VOTES}
        />
      );
    case "consent":
      return (
        <Notice
          headline={`${agreed} ${unrecordedMethod(passage)}.`}
          detail="Nobody objected, so there was no vote to record."
          learnMore={HOW_CONGRESS_VOTES}
        />
      );
    case "rule":
      return (
        <Notice
          headline={
            passage.earlier
              ? `${agreed} ${methodPhrase(passage.earlier)}, and later to a new version under the terms of another resolution.`
              : `${agreed} under the terms of another resolution.`
          }
          detail={`It didn’t hold a separate vote on the ${passage.earlier ? "new version" : "bill"}.`}
        />
      );
    case "recorded":
      return (
        <Notice
          headline={`${agreed} by a recorded vote${countSuffix(passage)}.`}
          detail={NO_MEMBER_VOTES}
        />
      );
    default:
      return (
        <Notice
          headline={`${agreed}.`}
          detail="Govroll doesn’t have a record of that vote."
        />
      );
  }
}

const TWO_THIRDS =
  "A proposed constitutional amendment needs two-thirds of the vote.";

function RejectionNotice({ passage }: { passage: ChamberPassage }) {
  const { amendment, count, ended, rejectionReason: reason } = passage;
  const chamber = chamberLabel(passage.chamber);
  const isProcedural =
    reason === "cloture" || reason === "tabled" || reason === "postponed";
  const held = isProcedural
    ? passage.proceduralRollCallCount
    : passage.passageRollCallCount;
  const missing =
    passage.how === "recorded" && held === 0 ? ` ${NO_MEMBER_VOTES}` : "";

  switch (reason) {
    case "cloture":
      return (
        <Notice
          headline="The Senate couldn’t end debate on this bill."
          detail={`That takes 60 votes${count ? `, and it got ${count.yeas}` : ""}. ${
            ended
              ? "The Senate never held a final vote on it."
              : "The Senate can try again, but it can’t hold a final vote until debate ends."
          }${missing}`}
          learnMore={`${HOW_CONGRESS_VOTES}#procedural`}
        />
      );
    case "suspension":
      return (
        <Notice
          headline={`The House voted on this bill under suspension of the rules and it didn’t pass${countSuffix(passage)}.`}
          detail={`${
            amendment
              ? TWO_THIRDS
              : "That fast track takes two-thirds of the vote."
          }${
            ended
              ? ""
              : amendment
                ? " The House could vote on it again, but it would need two-thirds then too."
                : " The House can still take it up the usual way."
          }${missing}`}
          learnMore={HOW_CONGRESS_VOTES}
        />
      );
    case "tabled":
      return (
        <Notice
          headline={
            count
              ? `The ${chamber} voted ${count.yeas}-${count.nays} to set this bill aside (table it).`
              : `The ${chamber} set this bill aside (tabled it).`
          }
          detail={`That ends it without a vote on the bill itself.${missing}`}
          learnMore={`${HOW_CONGRESS_VOTES}#procedural`}
        />
      );
    case "postponed":
      return (
        <Notice
          headline={`The ${chamber} set this bill aside (postponed it indefinitely).`}
          detail={`That ends it without a vote on the bill itself.${missing}`}
        />
      );
    case "changes":
      return (
        <Notice
          headline={`The ${chamber} voted on the ${chamber === "House" ? "Senate" : "House"}’s version of this bill and didn’t agree to it.`}
          detail={`${
            ended
              ? "The two never settled on one version."
              : "The two can still try to settle on one version."
          }${missing}`}
        />
      );
    default:
      return (
        <Notice
          headline={`The ${chamber} voted on this bill and it didn’t pass${countSuffix(passage)}.`}
          detail={`${amendment ? TWO_THIRDS : ""}${missing}`}
        />
      );
  }
}

function PendingNotice({ passage }: { passage: ChamberPassage }) {
  const chamber = chamberLabel(passage.chamber);
  const noFinalVote = passage.unknown
    ? `Our records don’t show whether the ${chamber} held a final vote on this bill.`
    : passage.ended
      ? `The ${chamber} didn’t hold a final vote on this bill before that Congress ended.`
      : `The ${chamber} hasn’t held a final vote on this bill yet.`;

  if (passage.proceduralRollCallCount > 0) {
    return (
      <Notice
        headline={noFinalVote}
        detail="It did vote on other steps, such as taking the bill up, changing it or setting it aside."
        learnMore={`${HOW_CONGRESS_VOTES}#procedural`}
      />
    );
  }
  return (
    <div className="bg-muted/30 text-muted-foreground rounded-lg border border-dashed px-3 py-2 text-sm">
      {passage.ended
        ? noFinalVote
        : `The ${chamber} hasn’t voted on this bill yet.`}
    </div>
  );
}

/** What to say above a chamber's cards. When it held a vote on passage and we
 *  have the votes, they speak for themselves. */
function ChamberNotice({ passage }: { passage: ChamberPassage }) {
  switch (passage.status) {
    case "passed_without_rollcall":
      return <PassedNotice passage={passage} />;
    case "rejected":
      return <RejectionNotice passage={passage} />;
    case "pending":
      return <PendingNotice passage={passage} />;
    default:
      return null;
  }
}

export function RepresentativesVotes({ billId }: { billId: number }) {
  const { address, setUserAddress } = useAddress();
  const [inputAddress, setInputAddress] = useState("");

  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: repsForBillQueryKey(billId, address),
    queryFn: ({ signal }) => fetchRepsForBill(billId, address, signal),
    enabled: !!address,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const reps: RepresentativeWithVote[] =
    (data?.representatives as RepresentativeWithVote[] | undefined) ?? [];
  const vacancies = data?.vacancies ?? [];
  const chamberPassage: ChamberPassage[] =
    (data?.chamberPassage as ChamberPassage[] | undefined) ?? [];
  const sponsorBioguideId = data?.sponsorBioguideId ?? null;
  const introducedDate = data?.introducedDate ?? null;
  const loading = isFetching && reps.length === 0;

  const handleSubmitAddress = () => {
    if (inputAddress.trim()) {
      setUserAddress(inputAddress.trim());
    }
  };

  if (!address) {
    return (
      <div className="space-y-3">
        <p className="text-muted-foreground text-base">
          Enter your address to see how your representatives voted on this bill.
        </p>
        <div className="bg-background focus-within:ring-ring flex items-center rounded-lg border focus-within:ring-2 focus-within:ring-offset-1">
          <Input
            value={inputAddress}
            onChange={(e) => setInputAddress(e.target.value)}
            placeholder="Enter your US street address"
            onKeyDown={(e) => e.key === "Enter" && handleSubmitAddress()}
            className="flex-1 border-0 shadow-none focus-visible:ring-0"
          />
          <Button
            size="sm"
            onClick={handleSubmitAddress}
            className="m-1 shrink-0"
          >
            Look up
          </Button>
        </div>
        <p className="text-muted-foreground text-sm">
          We use your address only to find your district. It goes to our server
          and to the services that look up addresses, and we don&apos;t save it
          in our database.{" "}
          <a
            href="https://github.com/howellandgibbs/govroll/blob/main/src/lib/civic-api.ts"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-foreground underline transition-colors"
          >
            See how it works
          </a>
        </p>
      </div>
    );
  }

  const passageByChamber = new Map(
    chamberPassage.map((p) => [p.chamber, p] as const),
  );

  const houseReps = reps.filter((r) => repChamberKey(r) === "house");
  const senateReps = reps.filter((r) => repChamberKey(r) === "senate");

  // Both chambers passed by voice / unanimous consent with no procedural
  // roll calls either → render a single combined notice up top instead of
  // two stacked per-chamber notices that say the same thing. If either
  // chamber recorded procedural votes, fall back to per-chamber notices
  // so each one sits above the cards it's about.
  const housePassage = passageByChamber.get("house");
  const senatePassage = passageByChamber.get("senate");
  const houseMethod = unrecordedMethod(housePassage);
  const senateMethod = unrecordedMethod(senatePassage);
  const bothUnrecorded =
    houseMethod !== null &&
    senateMethod !== null &&
    housePassage?.proceduralRollCallCount === 0 &&
    senatePassage?.proceduralRollCallCount === 0;

  // Sponsorship is the strongest engagement signal a rep can have on a
  // bill — it should never be muted away by "no recorded vote" framing.
  const repIsSponsor = (rep: RepresentativeWithVote): boolean =>
    sponsorBioguideId !== null && rep.bioguideId === sponsorBioguideId;

  const renderChamberGroup = (
    chamber: ChamberName,
    groupReps: RepresentativeWithVote[],
  ) => {
    const passage = passageByChamber.get(chamber);
    if (!passage) return null;

    // When the chamber passed without a recorded passage roll call, the
    // chamber notice replaces the vote column. We still surface per-rep
    // cards when there's a signal worth showing: the rep sponsored or
    // cosponsored the bill, or the rep has a procedural vote (motion to
    // suspend, motion to recommit, cloture) on this bill. All three are
    // accountability data even when final passage wasn't recorded.
    if (passage.status === "passed_without_rollcall") {
      const repsWithSignal = groupReps.filter(
        (r) =>
          repIsSponsor(r) || r.cosponsorship || r.vote !== NO_VOTE_SENTINEL,
      );
      const noVote =
        passage.how === "recorded" ? "No vote on record" : "No recorded vote";
      return (
        <div className="space-y-2">
          {/* Skip per-chamber notice when the combined notice upstream
              already covers both chambers. */}
          {!bothUnrecorded && <ChamberNotice passage={passage} />}
          {repsWithSignal.map((rep) => {
            const hasVote = rep.vote !== NO_VOTE_SENTINEL;
            const sponsor = repIsSponsor(rep);
            return (
              <RepCard
                key={rep.bioguideId}
                rep={rep}
                displayVote={hasVote ? rep.vote : noVote}
                muted={!hasVote && !sponsor}
                isSponsor={sponsor}
                introducedDate={introducedDate}
              />
            );
          })}
        </div>
      );
    }

    // For a rep we have no vote from. Before the chamber has voted, nobody
    // has. After it, a missing row doesn't mean they skipped the vote: the
    // official record lists the absent as "Not Voting". Usually they weren't
    // in Congress yet.
    const noVote =
      passage.status !== "pending" || passage.ended
        ? "No vote on record"
        : groupReps.every((r) => r.vote === NO_VOTE_SENTINEL)
          ? "Pending"
          : "Not yet";

    return (
      <div className="space-y-2">
        <ChamberNotice passage={passage} />
        {groupReps.map((rep) => {
          const isMissing = rep.vote === NO_VOTE_SENTINEL;
          const sponsor = repIsSponsor(rep);
          return (
            <RepCard
              key={rep.bioguideId}
              rep={rep}
              displayVote={isMissing ? noVote : rep.vote}
              muted={isMissing && !sponsor}
              isSponsor={sponsor}
              introducedDate={introducedDate}
            />
          );
        })}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-end">
        <button
          onClick={() => setUserAddress("")}
          className="text-muted-foreground hover:text-foreground text-xs transition-colors"
        >
          Change address
        </button>
      </div>

      {loading ? (
        <div className="text-muted-foreground flex items-center gap-2 py-4 text-base">
          <svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24">
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="4"
            />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
            />
          </svg>
          Finding your representatives...
        </div>
      ) : isError ? (
        // Error state — ink dashed frame on paper (flame is reserved for
        // "against"; errors never use it).
        <div className="border-ink bg-paper space-y-3 border border-dashed p-5 text-center">
          <p className="text-foreground text-base">
            We couldn&apos;t find your representatives for this address.
          </p>
          <p className="text-muted-foreground/90 mx-auto max-w-sm text-sm">
            Our geocoder occasionally rejects addresses it doesn&apos;t
            recognize. Try adding the ZIP code, removing an apartment number, or
            using a nearby street address.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <button
              onClick={() => refetch()}
              className="text-foreground border-rule hover:bg-muted/50 bg-paper inline-flex items-center gap-1.5 border px-3 py-1.5 text-xs font-medium transition-colors"
            >
              Try again
            </button>
            <button
              onClick={() => setUserAddress("")}
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors"
            >
              Enter a different address
            </button>
          </div>
        </div>
      ) : reps.length === 0 && vacancies.length === 0 ? (
        <p className="text-muted-foreground py-2 text-base">
          No representatives found for this bill.
        </p>
      ) : (
        <div className="space-y-3">
          {bothUnrecorded && (
            <CombinedNotice house={houseMethod} senate={senateMethod} />
          )}
          {houseReps.length > 0 && renderChamberGroup("house", houseReps)}
          {senateReps.length > 0 && renderChamberGroup("senate", senateReps)}
          {vacancies.map((seat, i) => (
            <p
              key={`vacancy-${i}`}
              className="bg-muted/30 text-muted-foreground rounded-lg border border-dashed px-3 py-2 text-sm"
            >
              Vacant seat: {seatLabel(seat)}. No one holds it in our current
              list of members.
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
