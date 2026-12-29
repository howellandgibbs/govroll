import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const afterMock = vi.fn();
vi.mock("next/server", () => ({ after: afterMock }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/scripts/fetch-bill-text", () => ({
  fetchBillTextFunction: vi.fn(),
}));

const { maybeFetchBillTextInBackground } =
  await import("./on-demand-bill-text");

const HOUR = 3_600_000;
const setClock = (iso: string) =>
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });

beforeEach(() => {
  vi.clearAllMocks();
  setClock("2026-12-28T15:00:00Z"); // six days before the 119th Congress ends
});
afterEach(() => {
  vi.useRealTimers();
});

function bill(overrides: {
  congress: number;
  hasFullText?: boolean;
  attemptedMsAgo?: number | null;
}) {
  const { congress, hasFullText = false, attemptedMsAgo = null } = overrides;
  return {
    id: 1,
    billId: `house_bill-574-${congress}`,
    hasFullText,
    textFetchAttemptedAt:
      attemptedMsAgo === null ? null : new Date(Date.now() - attemptedMsAgo),
  };
}

describe("maybeFetchBillTextInBackground", () => {
  it("does nothing when the bill already has text", () => {
    maybeFetchBillTextInBackground(bill({ congress: 119, hasFullText: true }));
    expect(afterMock).not.toHaveBeenCalled();
  });

  it("never re-fetches an ended Congress's bill from a page view", () => {
    // Attempted long ago — the old 1h cooldown would have allowed a retry.
    maybeFetchBillTextInBackground(
      bill({ congress: 104, attemptedMsAgo: 30 * 24 * HOUR }),
    );
    expect(afterMock).not.toHaveBeenCalled();
  });

  it("allows one first attempt for a never-tried archive bill", () => {
    maybeFetchBillTextInBackground(bill({ congress: 104 }));
    expect(afterMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the 1h cooldown for current-Congress bills", () => {
    maybeFetchBillTextInBackground(
      bill({ congress: 119, attemptedMsAgo: 10 * 60_000 }),
    );
    expect(afterMock).not.toHaveBeenCalled();

    maybeFetchBillTextInBackground(
      bill({ congress: 119, attemptedMsAgo: 2 * HOUR }),
    );
    expect(afterMock).toHaveBeenCalledTimes(1);
  });

  it("treats a Congress as current for 90 days after it ends", () => {
    // Its last bills get their text a week or two after they're introduced.
    const triedTwoHoursAgo = () =>
      maybeFetchBillTextInBackground(
        bill({ congress: 119, attemptedMsAgo: 2 * HOUR }),
      );
    setClock("2027-01-10T12:00:00Z");
    triedTwoHoursAgo();
    expect(afterMock).toHaveBeenCalledTimes(1);

    setClock("2027-04-04T12:00:00Z");
    triedTwoHoursAgo();
    expect(afterMock).toHaveBeenCalledTimes(1);
  });
});
