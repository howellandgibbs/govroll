import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// ImageResponse draws the card as a PNG. What it's given to draw is enough.
vi.mock("next/og", () => ({
  ImageResponse: class {
    constructor(readonly card: ReactElement) {}
  },
}));
const db = vi.hoisted(() => ({ bill: {} as Record<string, unknown> }));
vi.mock("@/lib/prisma", () => ({
  prisma: { bill: { findUnique: async () => db.bill } },
}));
vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));

const { default: OgImage } =
  await import("@/app/(dashboard)/bills/[congress]/[chamber]/[numberSlug]/opengraph-image");

async function card(bill: Record<string, unknown>): Promise<string> {
  db.bill = { congressNumber: 119, title: "A title", ...bill };
  const image = (await OgImage({
    params: Promise.resolve({
      congress: "119",
      chamber: "hr",
      numberSlug: "1-a-title",
    }),
  })) as unknown as { card: ReactElement };
  return renderToStaticMarkup(image.card);
}

const SAPPHIRE = "background-color:#4164FF";
const GOLD = "background-color:#FFB62E";
const count = (html: string, style: string) => html.split(style).length - 1;

describe("the image a shared bill link shows", () => {
  afterEach(() => vi.useRealTimers());

  it("gives the same status as the bill's page", async () => {
    // H.Res. 1486, still stored as introduced after the House tabled it.
    const html = await card({
      billId: "house_resolution-1486-119",
      billType: "house_resolution",
      currentStatus: "introduced",
      latestActionDate: new Date("2026-09-15"),
      actions: [
        {
          actionDate: new Date("2026-09-15"),
          chamber: "House",
          text: "On motion to table Agreed to by the Yeas and Nays: 232 - 147, 47 Present (Roll no. 298).",
          actionType: "Floor",
        },
      ],
    });
    expect(html).toContain("Tabled in the House");
    expect(html).not.toContain("Introduced");
    // Two stops, and it only made the first.
    expect(count(html, SAPPHIRE)).toBe(1);
    expect(count(html, "opacity:0.45")).toBe(1);
    expect(count(html, GOLD)).toBe(0);
  });

  it("clears all six stops of a law", async () => {
    const html = await card({
      billId: "house_bill-1-119",
      billType: "house_bill",
      currentStatus: "enacted_signed",
      latestActionDate: new Date("2025-07-04"),
      actions: [],
    });
    expect(html).toContain("Signed into law");
    expect(count(html, SAPPHIRE)).toBe(6);
    expect(count(html, GOLD)).toBe(0);
  });

  it("puts the gold stop where a moving bill is", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-29T18:00:00Z") });
    const html = await card({
      billId: "house_bill-2-119",
      billType: "house_bill",
      currentStatus: "passed_bill",
      latestActionDate: new Date("2026-12-18"),
      actions: [],
    });
    expect(count(html, SAPPHIRE)).toBe(4);
    expect(count(html, GOLD)).toBe(1);
    expect(html.indexOf(GOLD)).toBeGreaterThan(html.lastIndexOf(SAPPHIRE));
  });
});
