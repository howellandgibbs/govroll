// @vitest-environment jsdom
/**
 * What the bill page says a vote came to. The site once added up the member
 * votes it held, which are often short, and called H.R. 4 tied when it had
 * passed. It also said a resolution had passed when the House had voted to
 * table it. The votes here are real ones from its records.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null }) }));

import type { RollCallVote as RollCall } from "@/types";
import { RollCallCard, VoteOnBill } from "./vote-on-bill";

function rollCall(
  [yea, nay, notVoting]: [number, number, number],
  overrides: Partial<RollCall> = {},
): RollCall {
  return {
    rollCallNumber: 168,
    chamber: "house",
    votedAt: "2025-06-12T15:31:00.000Z",
    category: "passage",
    votes: [
      { vote: "Yea", count: yea },
      { vote: "Nay", count: nay },
      { vote: "Not Voting", count: notVoting },
    ],
    ...overrides,
  };
}

function official(
  yeas: number,
  nays: number,
  carried: boolean,
  date = "2025-06-12",
  overrides: Partial<NonNullable<RollCall["result"]>> = {},
): RollCall["result"] {
  return {
    chamber: "House",
    number: 168,
    date,
    yeas,
    nays,
    present: null,
    carried,
    motion: null,
    ...overrides,
  };
}

// Three hours behind Washington, where a midnight UTC date is the day before.
const timeZone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Los_Angeles";
});
afterAll(() => {
  if (timeZone === undefined) delete process.env.TZ;
  else process.env.TZ = timeZone;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RollCallCard", () => {
  it("gives the official result, not a count of the votes we hold", () => {
    render(
      <RollCallCard
        rollCall={rollCall([211, 211, 6], { result: official(214, 212, true) })}
      />,
    );
    expect(screen.getByText("Passed 214-212")).toBeInTheDocument();
    expect(screen.getByText("Yes: 214")).toBeInTheDocument();
    expect(screen.getByText("No: 212")).toBeInTheDocument();
    expect(screen.queryByText(/tied|211/i)).toBeNull();
    // Some of the four votes we're missing may be absences too.
    expect(screen.queryByText(/not voting/i)).toBeNull();
  });

  it("calls a tie a failure", () => {
    render(
      <RollCallCard
        rollCall={rollCall([49, 48, 2], {
          chamber: "senate",
          result: official(49, 49, false),
        })}
      />,
    );
    expect(screen.getByText("Failed 49-49")).toBeInTheDocument();
    expect(screen.queryByText(/passed|tied/i)).toBeNull();
  });

  it("names a vote that needed two-thirds", () => {
    render(
      <RollCallCard
        rollCall={rollCall([242, 177, 11], {
          category: "passage_suspension",
          result: official(242, 177, false),
        })}
      />,
    );
    expect(screen.getByText("Suspension failed · 242-177")).toBeInTheDocument();
    expect(screen.getByText("Not voting: 11")).toBeInTheDocument();
    expect(screen.queryByText(/passed/i)).toBeNull();
  });

  it("gives no count or result when most of a vote is missing", () => {
    // H.R. 8281 passed 221-198 in 2024.
    render(
      <RollCallCard
        rollCall={rollCall([0, 103, 8], {
          votedAt: "2024-07-10T21:22:00.000Z",
          result: null,
        })}
      />,
    );
    expect(
      screen.getByText(/don.t have the full record of this vote yet/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/passed|failed|103/i)).toBeNull();
  });

  it("reads a response from before the official result was sent", () => {
    render(<RollCallCard rollCall={rollCall([405, 5, 20])} />);
    expect(screen.getByText("Passed 405-5")).toBeInTheDocument();
    expect(screen.getByText("Not voting: 20")).toBeInTheDocument();
  });

  it("dates a vote by the day in Washington, wherever the reader is", () => {
    expect(new Date("2025-04-30T00:00:00.000Z").getDate()).toBe(29);
    render(
      <RollCallCard
        rollCall={rollCall([90, 6, 4], {
          chamber: "senate",
          votedAt: "2025-04-30T00:00:00.000Z",
        })}
      />,
    );
    expect(screen.getByText("Apr 30, 2025")).toBeInTheDocument();
  });

  it("takes the date from the official record when it has it", () => {
    // H.R. 8998's vote of the evening of Jul 24 is stored as the next morning.
    render(
      <RollCallCard
        rollCall={rollCall([180, 180, 7], {
          votedAt: "2024-07-25T01:49:00.000Z",
          result: official(210, 205, true, "2024-07-24"),
        })}
      />,
    );
    expect(screen.getByText("Jul 24, 2024")).toBeInTheDocument();
  });
});

describe("VoteOnBill", () => {
  async function renderWith(rollCalls: RollCall[]) {
    const votes = { publicVotes: [{ voteType: "For", count: 3 }] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ...votes,
          congressionalVotes: rollCalls.flatMap((r) => r.votes),
          rollCalls,
          latestVersion: null,
        }),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <VoteOnBill billId={1} />
      </QueryClientProvider>,
    );
    await screen.findByText("For: 3");
  }

  it("says that the House set a resolution aside, not that it passed", async () => {
    // H.Res. 939
    await renderWith([
      rollCall([237, 140, 9], {
        rollCallNumber: 322,
        votedAt: "2025-12-11T15:21:00.000Z",
        category: "impeachment",
        result: official(237, 140, true, "2025-12-11", {
          present: 47,
          motion: "table",
        }),
      }),
    ]);
    expect(
      screen.getByText("Voted 237-140 to set it aside (table)"),
    ).toBeInTheDocument();
    expect(screen.getByText("Present: 47")).toBeInTheDocument();
    expect(screen.queryByText(/passed|failed/i)).toBeNull();
  });

  it("has no result until a vote settles something", async () => {
    await renderWith([
      // H.Res. 878: the House refused to table it.
      rollCall([206, 211, 14], {
        rollCallNumber: 288,
        category: "procedural",
        votedAt: "2025-11-17T18:59:00.000Z",
        result: official(206, 211, false, "2025-11-17", { motion: "table" }),
      }),
      // H.Res. 939, as the site used to send it.
      rollCall([237, 140, 9], {
        rollCallNumber: 322,
        votedAt: "2025-12-11T15:21:00.000Z",
        category: "impeachment",
      }),
    ]);
    expect(screen.queryByText("Official Votes")).toBeNull();
    expect(screen.queryByText(/house vote|211|237/i)).toBeNull();
  });

  it("shows each chamber's latest vote on passage", async () => {
    await renderWith([
      rollCall([50, 45, 5], {
        chamber: "senate",
        rollCallNumber: 9,
        category: "procedural",
        votedAt: "2025-07-02T00:00:00.000Z",
      }),
      rollCall([49, 50, 0], {
        chamber: "senate",
        rollCallNumber: 372,
        votedAt: "2025-07-01T00:00:00.000Z",
        result: official(51, 50, true, "2025-07-01"),
      }),
      rollCall([215, 213, 0], {
        rollCallNumber: 190,
        votedAt: "2025-07-03T14:31:00.000Z",
        result: official(218, 214, true, "2025-07-03"),
      }),
      rollCall([212, 213, 2], {
        rollCallNumber: 145,
        votedAt: "2025-05-22T06:54:00.000Z",
        result: official(215, 214, true, "2025-05-22"),
      }),
    ]);
    expect(screen.getByText("Passed 51-50")).toBeInTheDocument();
    expect(screen.getByText("Passed 218-214")).toBeInTheDocument();
    expect(screen.queryByText("Passed 215-214")).toBeNull();
    expect(screen.queryByText(/50-45/)).toBeNull();
  });
});
