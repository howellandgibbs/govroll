import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TextNotAvailable } from "@/components/bills/reader/text-not-available";

// A bill introduced in the last weeks of the 119th Congress, which ends on
// Jan 3 2027. Texts take a week or two to be published.
const findBill = vi.fn();
const findText = vi.fn();
const findActions = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    bill: { findUnique: findBill },
    billTextVersion: {
      findFirst: findText,
      findMany: async () => [],
      count: async () => 0,
    },
    billAction: { findMany: findActions },
  },
}));
vi.mock("@/scripts/fetch-bill-text", () => ({
  fetchBillTextFunction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("404");
  },
  permanentRedirect: (url: string) => {
    throw new Error(`redirect to ${url}`);
  },
}));

const { default: BillReaderPage } = await import("./page");

const readPage = (congress: string, chamber = "hr") =>
  BillReaderPage({
    params: Promise.resolve({
      congress,
      chamber,
      numberSlug: "11604-late-bill-act",
    }),
  });

beforeEach(() => {
  findBill.mockImplementation(async ({ where }) => ({
    id: 1,
    billId: where.billId ?? "",
    title: "Late Bill Act",
    billType: where.billId?.startsWith("house_resolution")
      ? "house_resolution"
      : "house_bill",
    currentStatus: "introduced",
    congressNumber: 119,
    latestActionDate: null,
    textFetchAttemptedAt: new Date(),
    fullText: null,
  }));
  findText.mockResolvedValue(null);
  findActions.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("where the reading page says a bill stands", () => {
  beforeEach(() => {
    findText.mockResolvedValue({
      id: 1,
      versionCode: "ih",
      versionType: "Introduced in House",
      versionDate: new Date("2026-12-10"),
      fullText:
        "SECTION 1. SHORT TITLE.\n\nThis Act may be cited as the Late Bill Act.",
      sectionCaptions: null,
      isSubstantive: true,
    });
  });

  it("is what its action log shows, as on the bill's own page", async () => {
    // How the House ended H.Res. 1690, which is stored as introduced.
    findActions.mockResolvedValue([
      {
        actionDate: new Date("2026-12-10"),
        chamber: "House",
        text: "On motion to table the measure Agreed to by the Yeas and Nays: 232 - 147, 47 Present (Roll no. 298).",
        actionType: "Floor",
      },
    ]);
    expect((await readPage("119", "hres")).props.bill).toMatchObject({
      currentStatus: "fail_originating_house",
      statusHeadline: "Tabled in the House",
      statusDetail: expect.stringContaining("without a vote on the resolution"),
    });
  });

  it("is over once its Congress is", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2027-01-04T15:00:00Z"),
    });
    expect((await readPage("119")).props.bill.statusDetail).toContain(
      "That Congress has ended",
    );
  });
});

describe("the reading page of a bill we have no text for", () => {
  it.each([
    ["while its Congress sits", "2026-12-28T15:00:00Z"],
    ["the day after its Congress ends", "2027-01-04T15:00:00Z"],
    ["up to 90 days after that", "2027-04-02T15:00:00Z"],
  ])("says the text isn't in yet %s", async (_when, now) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
    expect((await readPage("119")).type).toBe(TextNotAvailable);
  });

  it("is a 404 after that, when no text is coming", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2027-04-04T15:00:00Z"),
    });
    await expect(readPage("119")).rejects.toThrow("404");
  });

  it("is a 404 for the bills of long ago", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-12-28T15:00:00Z"),
    });
    await expect(readPage("104")).rejects.toThrow("404");
  });
});
