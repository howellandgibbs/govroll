// @vitest-environment jsdom
/**
 * The two lists of votes on a member's page: a vote carries the date it had in
 * Washington, and one that wasn't on passage says what it was on.
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { RepVoteRecord } from "@/types";

vi.mock("next/link", () => ({
  default: ({ href, children }: Record<string, unknown>) => (
    <a href={String(href)}>{children as React.ReactNode}</a>
  ),
}));

import { RepKeyVotes } from "./rep-key-votes";
import { VoteComparisonFeed } from "./vote-comparison-feed";

// Three hours behind Washington, where a midnight UTC date is the day before.
const timeZone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Los_Angeles";
});
afterAll(() => {
  if (timeZone === undefined) delete process.env.TZ;
  else process.env.TZ = timeZone;
});
afterEach(cleanup);

function vote(overrides: Partial<RepVoteRecord> = {}): RepVoteRecord {
  return {
    billId: 1,
    billSlug: "senate_joint_resolution-49-119",
    title: "A joint resolution",
    date: "2025-04-08T00:00:00.000Z",
    repVote: "Yea",
    link: "https://www.congress.gov/",
    category: "passage",
    billStatus: "introduced",
    rollCallNumber: 225,
    chamber: "senate",
    // A Senate vote from Voteview, which gives only the day.
    votedAt: "2025-04-30T00:00:00.000Z",
    ...overrides,
  };
}

it("dates votes by the day in Washington", () => {
  render(<RepKeyVotes keyVotes={[vote()]} repFirstName="Test" />);
  expect(screen.getByText("Apr 30, 2025")).toBeInTheDocument();
  cleanup();

  render(<VoteComparisonFeed votingRecord={[vote()]} userVotes={null} />);
  expect(screen.getByText("Apr 30, 2025")).toBeInTheDocument();
});

it("says a key vote was on a veto, not on the bill", () => {
  render(
    <RepKeyVotes
      keyVotes={[vote({ category: "veto_override", repVote: "No" })]}
      repFirstName="Test"
    />,
  );
  expect(
    screen.getByText("Apr 30, 2025 · to override the veto"),
  ).toBeInTheDocument();
});

it("says what a vote was on when it wasn't passage", () => {
  // H.Res. 939, which the House voted to table.
  const { rerender } = render(
    <VoteComparisonFeed
      votingRecord={[vote({ category: "impeachment" })]}
      userVotes={{ 1: "For" }}
    />,
  );
  expect(screen.getByText("on a procedural step")).toBeInTheDocument();
  expect(screen.queryByText("Same position")).toBeNull();

  rerender(
    <VoteComparisonFeed
      votingRecord={[vote({ category: "unknown" })]}
      userVotes={null}
    />,
  );
  expect(screen.getByText("on a related question")).toBeInTheDocument();
  expect(screen.queryByText(/vote vote/)).toBeNull();
});

it("names each vote in a bill's history", () => {
  render(
    <VoteComparisonFeed
      votingRecord={[
        vote({ rollCallNumber: 1, category: "recommit" }),
        vote({ rollCallNumber: 2, category: "unknown" }),
        vote({ rollCallNumber: 3 }),
      ]}
      userVotes={null}
    />,
  );
  fireEvent.click(screen.getByText("3 votes on this bill"));
  expect(screen.getByText("Motion to recommit")).toBeInTheDocument();
  expect(screen.getByText("Other vote")).toBeInTheDocument();
  expect(screen.getByText("Final passage")).toBeInTheDocument();
});
