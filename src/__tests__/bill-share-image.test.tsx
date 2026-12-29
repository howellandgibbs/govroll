import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// ImageResponse draws the card as a PNG. What it's given to draw is enough.
vi.mock("next/og", () => ({
  ImageResponse: class {
    constructor(readonly card: ReactElement) {}
  },
}));
// H.Res. 1486, still stored as introduced after the House tabled it.
vi.mock("@/lib/prisma", () => ({
  prisma: {
    bill: {
      findUnique: async () => ({
        billId: "house_resolution-1486-119",
        billType: "house_resolution",
        congressNumber: 119,
        currentStatus: "introduced",
        latestActionDate: new Date("2026-09-15"),
        title: "A resolution",
        actions: [
          {
            actionDate: new Date("2026-09-15"),
            chamber: "House",
            text: "On motion to table Agreed to by the Yeas and Nays: 232 - 147, 47 Present (Roll no. 298).",
            actionType: "Floor",
          },
        ],
      }),
    },
  },
}));
vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));

const { default: OgImage } =
  await import("@/app/(dashboard)/bills/[congress]/[chamber]/[numberSlug]/opengraph-image");

describe("the image a shared bill link shows", () => {
  it("gives the same status as the bill's page", async () => {
    const image = (await OgImage({
      params: Promise.resolve({
        congress: "119",
        chamber: "hres",
        numberSlug: "1486-a-resolution",
      }),
    })) as unknown as { card: ReactElement };
    const html = renderToStaticMarkup(image.card);
    expect(html).toContain("Tabled in the House");
    expect(html).not.toContain("Introduced");
  });
});
