// @vitest-environment jsdom
/**
 * The member card under an AI answer. It used to say "Voted Yes" of any vote,
 * so a member who voted to set a resolution aside looked like a supporter.
 */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { RepresentativeWithVote } from "@/types";

vi.mock("next/link", () => ({
  default: ({ href, children }: Record<string, unknown>) => (
    <a href={String(href)}>{children as React.ReactNode}</a>
  ),
}));
vi.mock("@/components/representatives/rep-photo", () => ({
  RepPhoto: () => null,
}));

import { RepActionCard } from "./rep-action-card";

afterEach(cleanup);

function rep(
  overrides: Partial<RepresentativeWithVote> = {},
): RepresentativeWithVote {
  return {
    id: 1,
    bioguideId: "T000001",
    slug: "test-member",
    firstName: "Test",
    lastName: "Member",
    name: "Test Member",
    state: "OH",
    district: "3",
    party: "Democratic",
    chamber: "representative",
    imageUrl: null,
    link: null,
    phone: null,
    vote: "Yea",
    voteCategory: "passage",
    voteMotion: null,
    voteChamber: "house",
    voteDate: null,
    voteHistory: null,
    cosponsorship: null,
    ...overrides,
  };
}

const toTable = rep({ voteCategory: "impeachment", voteMotion: "table" });

it("says what a member voted on when it wasn't the bill", () => {
  const { container } = render(
    <RepActionCard promoted={toTable} userReps={[toTable]} isWhyIntent />,
  );
  expect(container).toHaveTextContent(
    "ask why they voted Yes to set it aside (table)",
  );
  expect(container).toHaveTextContent("OH-3 · Voted Yes to set it aside");
});

it("doesn't claim to know whether a member explained their vote", () => {
  const { container } = render(
    <RepActionCard promoted={rep()} userReps={[]} isWhyIntent />,
  );
  expect(container).toHaveTextContent(
    "Govroll has no statement from Test Member on this vote — call their office to ask why",
  );
  expect(container).not.toHaveTextContent(/publicly|explained/);
});

it("says it in the list of your own members too", () => {
  const { container } = render(
    <RepActionCard promoted={null} userReps={[toTable]} isWhyIntent={false} />,
  );
  expect(container).toHaveTextContent("T. MemberYesto set it aside (table)");
});

it.each([
  [rep(), "T. MemberYes"],
  [rep({ vote: "No vote recorded", voteCategory: null }), "T. Member"],
])("adds nothing to a vote on the bill, or to none: %#", (member, row) => {
  const { getByRole } = render(
    <RepActionCard promoted={null} userReps={[member]} isWhyIntent={false} />,
  );
  expect(getByRole("link").textContent).toBe(row);
});
