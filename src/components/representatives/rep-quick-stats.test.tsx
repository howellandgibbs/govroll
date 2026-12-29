// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { RepQuickStats } from "./rep-quick-stats";

afterEach(cleanup);

/** The figure on the card with this label. */
const figure = (label: string) =>
  screen.getByText(label).previousElementSibling?.textContent;

describe("RepQuickStats", () => {
  it("doesn't count a missed vote as a vote cast", () => {
    // Lindsey Graham's votes, as the site had them on Dec 28 2026.
    render(
      <RepQuickStats
        stats={{
          totalVotes: 455,
          missedVotes: 8,
          missedVotePct: 2,
          yeaCount: 216,
          nayCount: 231,
        }}
        sponsoredBillsCount={37}
      />,
    );
    expect(figure("Votes Cast")).toBe("447");
    expect(figure("Attendance")).toBe("98%");
    expect(figure("Voted Yea")).toBe("48%");
    expect(figure("Bills Sponsored")).toBe("37");
  });

  it("says 100% attendance only when no vote was missed", () => {
    // Hakeem Jeffries' votes on the same day, and then without the two misses.
    const stats = {
      totalVotes: 879,
      missedVotes: 2,
      missedVotePct: 0,
      yeaCount: 391,
      nayCount: 483,
    };
    const { rerender } = render(
      <RepQuickStats stats={stats} sponsoredBillsCount={0} />,
    );
    expect(figure("Attendance")).toBe("99%");

    rerender(
      <RepQuickStats
        stats={{ ...stats, missedVotes: 0 }}
        sponsoredBillsCount={0}
      />,
    );
    expect(figure("Attendance")).toBe("100%");
  });

  it("gives no percentages for somebody who hasn't voted yet", () => {
    render(
      <RepQuickStats
        stats={{
          totalVotes: 0,
          missedVotes: 0,
          missedVotePct: 0,
          yeaCount: 0,
          nayCount: 0,
        }}
        sponsoredBillsCount={0}
      />,
    );
    expect(figure("Votes Cast")).toBe("0");
    expect(figure("Attendance")).toBe("—");
    expect(figure("Voted Yea")).toBe("—");
  });
});
