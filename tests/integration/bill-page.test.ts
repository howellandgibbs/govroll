import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import BillDetailPage from "@/app/(dashboard)/bills/[congress]/[chamber]/[numberSlug]/page";
import { seedBill, seedRepresentative } from "./fixtures";

// The part that runs in the browser: votes, comments and the chat.
vi.mock(
  "@/app/(dashboard)/bills/[congress]/[chamber]/[numberSlug]/interactive",
  () => ({ BillDetailInteractive: () => null }),
);

/** A bill that the Senate passed on Mar 3 and the House got on Mar 9. */
const passedSenate = (overrides: Parameters<typeof seedBill>[0] = {}) =>
  seedBill({
    billId: "senate_bill-4-119",
    billType: "senate_bill",
    title: "Test Act",
    currentStatus: "passed_senate",
    introducedDate: new Date("2026-01-15"),
    currentStatusDate: new Date("2026-03-03"),
    latestActionDate: new Date("2026-03-09"),
    latestActionText: "Held at the desk.",
    // Or the page would fetch the bill's text in the background.
    textFetchAttemptedAt: new Date(),
    ...overrides,
  });

const padilla = () =>
  seedRepresentative({
    bioguideId: "P000145",
    slug: "alejandro-padilla",
    firstName: "Alejandro",
    lastName: "Padilla",
    nickname: "Alex",
    officialName: "Alex Padilla",
    chamber: "senator",
  });

/** The bill's page, as sent to the browser. */
async function billPage() {
  const page = await BillDetailPage({
    params: Promise.resolve({
      congress: "119",
      chamber: "s",
      numberSlug: "4-test-act",
    }),
  });
  return renderToStaticMarkup(page);
}

/** What the page says, without the markup. */
const billPageText = async () =>
  (await billPage()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

describe("bill page", () => {
  it("dates the last action by that action, not by the change of status", async () => {
    await passedSenate();
    expect(await billPageText()).toContain(
      "Introduced Jan 15, 2026 Last action Mar 9, 2026",
    );
  });

  it("gives no date when the last action isn't known", async () => {
    // As with a bill whose actions we haven't read.
    await passedSenate({ latestActionDate: undefined });
    expect(await billPageText()).not.toContain("Last action");
  });

  it("links the sponsor to their page, whatever first name each goes by", async () => {
    await padilla();
    await passedSenate({
      sponsor: "Sen. Padilla, Alex [D-CA]",
      sponsorBioguideId: "P000145",
    });
    const html = await billPage();
    expect(html).toContain('href="/representatives/alejandro-padilla"');
    expect(html).toContain('src="/api/photos/P000145"');
  });

  it("names the sponsor as their own page does", async () => {
    await seedRepresentative({
      bioguideId: "S000148",
      slug: "charles-schumer",
      firstName: "Charles",
      lastName: "Schumer",
      nickname: "Chuck",
      officialName: "Charles E. Schumer",
      chamber: "senator",
    });
    await passedSenate({
      sponsor: "Sen. Schumer, Charles E. [D-NY]",
      sponsorBioguideId: "S000148",
    });
    const html = await billPage();
    expect(html).toContain("Chuck Schumer");
    expect(html).not.toContain("Charles");
  });

  it("goes by the name when the bill has no id for its sponsor", async () => {
    await padilla();
    await passedSenate({ sponsor: "Sen. Padilla, Alex [D-CA]" });
    expect(await billPage()).toContain(
      'href="/representatives/alejandro-padilla"',
    );
  });

  it("links nobody else when the sponsor has no page", async () => {
    // Same name, state and party as an earlier member.
    await padilla();
    await passedSenate({
      sponsor: "Sen. Padilla, Alex [D-CA]",
      sponsorBioguideId: "P999999",
    });
    const html = await billPage();
    expect(html).toContain("Alex Padilla");
    expect(html).not.toContain('href="/representatives/');
  });
});
