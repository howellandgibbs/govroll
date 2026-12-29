// @vitest-environment jsdom
/**
 * "How your representatives voted", on a bill's page. It used to say a member
 * "did not vote" whenever we had no row for them, though most weren't in
 * Congress yet; that no record existed of votes we hadn't loaded; and "Yes" to
 * a resolution for members who had voted to table it.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChamberPassage } from "@/lib/passage-summary";
import type { SeatInCongress } from "@/lib/representative-utils";

vi.mock("next/link", () => ({
  default: ({ href, children }: Record<string, unknown>) => (
    <a href={String(href)}>{children as React.ReactNode}</a>
  ),
}));
vi.mock("@/components/representatives/rep-photo", () => ({
  RepPhoto: () => null,
}));

import { RepresentativesVotes } from "./representatives-votes";

// Three hours behind Washington, where a midnight UTC date is the day before.
const timeZone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Los_Angeles";
});
afterAll(() => {
  if (timeZone === undefined) delete process.env.TZ;
  else process.env.TZ = timeZone;
});
beforeEach(() => localStorage.setItem("govroll_address", "1 Main St"));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function rep(overrides: Record<string, unknown> = {}) {
  return {
    bioguideId: "T000001",
    slug: "test-member",
    firstName: "Test",
    lastName: "Member",
    state: "OH",
    district: "3",
    party: "Democratic",
    chamber: "representative",
    vote: "Yea",
    voteCategory: "passage",
    voteMotion: null,
    voteChamber: "house",
    voteHistory: null,
    cosponsorship: null,
    ...overrides,
  };
}

const noVote = { vote: "No vote recorded", voteCategory: null };

function passage(overrides: Partial<ChamberPassage> = {}): ChamberPassage {
  return {
    chamber: "house",
    status: "passed_with_rollcall",
    passageRollCallCount: 1,
    proceduralRollCallCount: 0,
    ended: false,
    ...overrides,
  };
}

/** The page's text once `answer` has loaded. */
async function show(answer: {
  representatives: ReturnType<typeof rep>[];
  vacancies?: SeatInCongress[];
  chamberPassage: ChamberPassage[];
}): Promise<string> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        sponsorBioguideId: null,
        introducedDate: null,
        ...answer,
      }),
    ),
  );
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <RepresentativesVotes billId={1} />
    </QueryClientProvider>,
  );
  await vi.waitFor(() =>
    expect(container.textContent).not.toContain("Finding your"),
  );
  return container.textContent ?? "";
}

describe("a member's vote", () => {
  it("says there's no vote on record, not that they didn't vote", async () => {
    // Sherrod Brown, on H.R. 1: he wasn't a senator in 2025.
    const text = await show({
      representatives: [rep({ ...noVote, chamber: "senator" })],
      chamberPassage: [passage({ chamber: "senate" })],
    });
    expect(text).toContain("No vote on record");
    expect(text).not.toMatch(/did not vote/i);
  });

  it("keeps Not Voting for a member the record lists as absent", async () => {
    const text = await show({
      representatives: [rep({ vote: "Not Voting" })],
      chamberPassage: [passage()],
    });
    expect(text).toContain("Not Voting");
    expect(text).not.toContain("No vote on record");
  });

  it("says when a yes was to table the resolution", async () => {
    // H.Res. 939
    const text = await show({
      representatives: [
        rep({ voteCategory: "impeachment", voteMotion: "table" }),
      ],
      chamberPassage: [
        passage({
          status: "rejected",
          rejectionReason: "tabled",
          passageRollCallCount: 0,
          proceduralRollCallCount: 1,
          how: "recorded",
          count: { yeas: 237, nays: 140 },
        }),
      ],
    });
    expect(text).toContain("Yesto set it aside (table)");
    expect(text).toContain(
      "The House voted 237-140 to set this bill aside (table it).",
    );
  });

  it("doesn't call a resolution voted down when it was only set aside", async () => {
    // S.J.Res. 12
    const text = await show({
      representatives: [rep({ ...noVote, chamber: "senator" })],
      chamberPassage: [
        passage({
          chamber: "senate",
          status: "rejected",
          rejectionReason: "postponed",
          passageRollCallCount: 0,
          proceduralRollCallCount: 1,
          how: "consent",
        }),
      ],
    });
    expect(text).toContain(
      "The Senate set this bill aside (postponed it indefinitely).",
    );
    expect(text).toContain("without a vote on the bill itself");
    expect(text).not.toContain("didn’t pass");
  });

  it("says when a senator cast it in the House", async () => {
    const text = await show({
      representatives: [rep({ chamber: "senator", voteChamber: "house" })],
      chamberPassage: [passage({ chamber: "senate" })],
    });
    expect(text).toContain("Yesin the House");
  });

  it("dates and labels each vote in the history", async () => {
    // A Senate vote from Voteview, which gives only the day.
    await show({
      representatives: [
        rep({
          chamber: "senator",
          voteChamber: "senate",
          voteHistory: [
            {
              vote: "Yea",
              rollCallNumber: 372,
              chamber: "senate",
              votedAt: "2025-07-01T00:00:00.000Z",
              category: "passage",
              motion: null,
            },
            {
              vote: "Nay",
              rollCallNumber: 330,
              chamber: "senate",
              votedAt: "2025-06-28T00:00:00.000Z",
              category: "procedural",
              motion: null,
            },
          ],
        }),
      ],
      chamberPassage: [passage({ chamber: "senate" })],
    });
    fireEvent.click(screen.getByTitle("View vote history"));
    expect(
      screen.getByText("Senate — Jul 1, 2025, on passage"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Senate — Jun 28, 2025, on a procedural step"),
    ).toBeInTheDocument();
  });
});

describe("what each chamber did", () => {
  const unrecorded = {
    status: "passed_without_rollcall",
    passageRollCallCount: 0,
  } as const;
  const bothSeats = [
    rep(noVote),
    rep({ ...noVote, bioguideId: "T000002", chamber: "senator" }),
  ];

  it("says how each agreed when neither recorded names", async () => {
    // H.R. 504
    const text = await show({
      representatives: bothSeats,
      chamberPassage: [
        passage({ ...unrecorded, how: "voice" }),
        passage({ ...unrecorded, chamber: "senate", how: "consent" }),
      ],
    });
    expect(text).toContain(
      "The House agreed to this bill by voice vote, and the Senate by unanimous consent. There’s no record of how each member voted.",
    );
  });

  it("keeps the two apart when one of them recorded another vote", async () => {
    // One notice for both would stand above the senator's Yes to end debate.
    const text = await show({
      representatives: [
        bothSeats[0],
        rep({
          bioguideId: "T000002",
          chamber: "senator",
          voteCategory: "cloture",
          voteChamber: "senate",
        }),
      ],
      chamberPassage: [
        passage({ ...unrecorded, how: "voice" }),
        passage({
          ...unrecorded,
          chamber: "senate",
          how: "voice",
          proceduralRollCallCount: 1,
        }),
      ],
    });
    expect(text).toContain("The House agreed to this bill by voice vote.");
    expect(text).toMatch(
      /The Senate agreed to this bill by voice vote\..*to end debate \(cloture\)/,
    );
    expect(text).not.toContain("Both chambers");
  });

  it("tells a bill's voice vote from what a resolution settled later", async () => {
    // H.R. 1520, and H.Res. 668, which only had the resolution
    const byRule = { ...unrecorded, how: "rule" } as const;
    const later = await show({
      representatives: [bothSeats[0]],
      chamberPassage: [passage({ ...byRule, earlier: "voice" })],
    });
    expect(later).toContain(
      "The House agreed to this bill by voice vote, and later to a new version under the terms of another resolution. It didn’t hold a separate vote on the new version.",
    );
    cleanup();

    const only = await show({
      representatives: [bothSeats[0]],
      chamberPassage: [passage(byRule)],
    });
    expect(only).toContain(
      "The House agreed to this bill under the terms of another resolution. It didn’t hold a separate vote on the bill.",
    );
  });

  it("doesn't deny a recorded vote we haven't loaded", async () => {
    // H.J.Res. 7 of 2023
    const cosponsor = rep({
      ...noVote,
      cosponsorship: {
        sponsoredAt: "2023-01-09T00:00:00.000Z",
        isOriginal: true,
        withdrawnAt: null,
      },
    });
    const text = await show({
      representatives: [cosponsor, bothSeats[1]],
      chamberPassage: [
        passage({
          ...unrecorded,
          how: "recorded",
          count: { yeas: 229, nays: 197 },
        }),
        passage({
          ...unrecorded,
          chamber: "senate",
          how: "recorded",
          count: { yeas: 68, nays: 23 },
        }),
      ],
    });
    expect(text).toContain(
      "The House agreed to this bill by a recorded vote, 229-197. Govroll doesn’t have how each member voted.",
    );
    expect(text).toContain(
      "The Senate agreed to this bill by a recorded vote, 68-23.",
    );
    expect(text).toContain("No vote on record");
    expect(text).not.toMatch(/doesn’t exist|no record/i);
  });

  it("claims no more than the answer says", async () => {
    // Also what an answer from before `how` looks like.
    const text = await show({
      representatives: bothSeats,
      chamberPassage: [
        passage(unrecorded),
        passage({ ...unrecorded, chamber: "senate" }),
      ],
    });
    expect(text).toContain(
      "The House agreed to this bill. Govroll doesn’t have a record of that vote.",
    );
    expect(text).not.toMatch(/voice|consent|doesn’t exist/i);
  });

  it.each([
    [
      {
        rejectionReason: "suspension",
        how: "recorded",
        count: { yeas: 242, nays: 177 },
      },
      "it didn’t pass, 242-177. That fast track takes two-thirds of the vote. The House can still take it up the usual way.",
    ],
    [
      {
        rejectionReason: "passage",
        how: "recorded",
        count: { yeas: 211, nays: 213 },
      },
      "The House voted on this bill and it didn’t pass, 211-213.",
    ],
    // H.J.Res. 139 of the 119th, and H.J.Res. 88 of the 109th.
    [
      {
        amendment: true,
        rejectionReason: "suspension",
        how: "recorded",
        count: { yeas: 211, nays: 207 },
      },
      "it didn’t pass, 211-207. A proposed constitutional amendment needs two-thirds of the vote. The House could vote on it again, but it would need two-thirds then too.",
    ],
    [
      {
        amendment: true,
        rejectionReason: "passage",
        how: "recorded",
        count: { yeas: 236, nays: 187 },
      },
      "it didn’t pass, 236-187. A proposed constitutional amendment needs two-thirds of the vote.",
    ],
    [
      { rejectionReason: "changes", how: "recorded" },
      "The House voted on the Senate’s version of this bill and didn’t agree to it.",
    ],
    [
      {
        chamber: "senate",
        rejectionReason: "cloture",
        passageRollCallCount: 0,
        how: "recorded",
        count: { yeas: 52, nays: 47 },
      },
      "That takes 60 votes, and it got 52. The Senate can try again, but it can’t hold a final vote until debate ends. Govroll doesn’t have how each member voted.",
    ],
  ] satisfies [Partial<ChamberPassage>, string][])(
    "explains a rejection: %o",
    async (rejection, says) => {
      const text = await show({
        representatives: bothSeats,
        chamberPassage: [passage({ status: "rejected", ...rejection })],
      });
      expect(text).toContain(says);
    },
  );

  it("doesn't offer an amendment another vote once the Congress is over", async () => {
    const text = await show({
      representatives: [rep()],
      chamberPassage: [
        passage({
          amendment: true,
          status: "rejected",
          rejectionReason: "suspension",
          how: "recorded",
          count: { yeas: 211, nays: 207 },
          ended: true,
        }),
      ],
    });
    expect(text).toContain("needs two-thirds of the vote.");
    expect(text).not.toMatch(/again|usual way/);
  });

  it("doesn't suggest a vote is coming once the Congress is over", async () => {
    const pending = { status: "pending", passageRollCallCount: 0 } as const;
    const now = await show({
      representatives: [rep(noVote)],
      chamberPassage: [passage(pending)],
    });
    expect(now).toContain("The House hasn’t voted on this bill yet.");
    expect(now).toContain("Pending");
    cleanup();

    const after = await show({
      representatives: [rep(noVote)],
      chamberPassage: [passage({ ...pending, ended: true })],
    });
    expect(after).toContain(
      "The House didn’t hold a final vote on this bill before that Congress ended.",
    );
    expect(after).toContain("No vote on record");
    expect(after).not.toMatch(/pending|yet/i);
    cleanup();

    const unknown = await show({
      representatives: [rep(noVote)],
      chamberPassage: [passage({ ...pending, ended: true, unknown: true })],
    });
    expect(unknown).toContain(
      "Our records don’t show whether the House held a final vote on this bill.",
    );
    expect(unknown).not.toMatch(/didn’t|hasn’t/);
  });
});

it("says so when nobody holds the seat", async () => {
  // Los Angeles City Hall, on H.Res. 893, which only the House votes on.
  const nobody = { representatives: [], chamberPassage: [passage()] };
  const text = await show({
    ...nobody,
    vacancies: [{ chamber: "representative", state: "CA", district: "34" }],
  });
  expect(text).toContain("Vacant seat: U.S. Representative, CA-34.");
  expect(text).not.toContain("No representatives found");
  cleanup();

  expect(await show(nobody)).toContain("No representatives found");
});

it("says that the address leaves the device", () => {
  localStorage.clear();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RepresentativesVotes billId={1} />
    </QueryClientProvider>,
  );
  expect(screen.queryByText(/never saved/)).toBeNull();
  expect(
    screen.getByText(/It goes to our server and to the services/),
  ).toBeInTheDocument();
});
