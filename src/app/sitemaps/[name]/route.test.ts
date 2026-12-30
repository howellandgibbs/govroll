import type { Metadata } from "next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SITEMAP_CACHE_CONTROL, SITEMAP_PAGE_SIZE } from "@/lib/sitemap-xml";
import { SITE_URL } from "@/lib/site-url";

const billFindMany = vi.fn();
const repFindMany = vi.fn();
const repFindUnique = vi.fn();

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    bill: { findMany: billFindMany },
    representative: { findMany: repFindMany, findUnique: repFindUnique },
  },
}));

const { GET } = await import("./route");

/** The page behind each address that isn't a member's or a bill's. */
const STATIC_PAGES: Record<string, () => Promise<{ metadata: Metadata }>> = {
  "/": () => import("@/app/page"),
  "/bills": () => import("@/app/(dashboard)/bills/page"),
  "/about": () => import("@/app/about/page"),
  "/about/how-congress-votes": () =>
    import("@/app/about/how-congress-votes/page"),
  "/contact": () => import("@/app/contact/page"),
  "/privacy": () => import("@/app/privacy/page"),
  "/terms": () => import("@/app/terms/page"),
  "/support": () => import("@/app/support/page"),
  "/made-possible-by": () => import("@/app/made-possible-by/page"),
};

/** What the page at one of our addresses says about itself. */
async function metadataAt(path: string): Promise<Metadata> {
  const slug = path.match(/^\/representatives\/(.+)$/)?.[1];
  if (!slug) return (await STATIC_PAGES[path]()).metadata;
  const page = await import("@/app/(dashboard)/representatives/[slug]/page");
  return page.generateMetadata({ params: Promise.resolve({ slug }) });
}

function get(name: string) {
  return GET(new Request(`https://www.govroll.com/sitemaps/${name}`), {
    params: Promise.resolve({ name }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /sitemaps/[name]", () => {
  it("serves static pages + representatives as pages.xml", async () => {
    repFindMany.mockResolvedValue([
      { bioguideId: "P000197", slug: "nancy-pelosi" },
      { bioguideId: "X000001", slug: null },
    ]);
    const res = await get("pages.xml");
    const xml = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(SITEMAP_CACHE_CONTROL);
    expect(xml).toContain("<loc>https://www.govroll.com</loc>");
    expect(xml).toContain("<loc>https://www.govroll.com/bills</loc>");
    expect(xml).toContain(
      "<loc>https://www.govroll.com/representatives/nancy-pelosi</loc>",
    );
    expect(xml).toContain(
      "<loc>https://www.govroll.com/representatives/X000001</loc>",
    );
    // Everybody with a page is listed, whether or not they're still in office.
    expect(repFindMany.mock.calls[0][0]).not.toHaveProperty("where");
  });

  it("lists only pages that give the listed address as their own", async () => {
    // Every page used to give the home page's, so search engines were told
    // that 555 of these 556 were copies of it.
    const members = [
      { bioguideId: "P000197", slug: "nancy-pelosi" },
      { bioguideId: "X000001", slug: null },
    ];
    repFindMany.mockResolvedValue(members);
    repFindUnique.mockImplementation(({ where }) =>
      Promise.resolve(
        members.find((m) =>
          "slug" in where
            ? m.slug === where.slug
            : m.bioguideId === where.bioguideId,
        ) ?? null,
      ),
    );
    const xml = await (await get("pages.xml")).text();
    const listed = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(
      ([, loc]) => new URL(loc).href,
    );
    expect(listed).toHaveLength(Object.keys(STATIC_PAGES).length + 2);

    for (const address of listed) {
      const { alternates, openGraph } = await metadataAt(
        new URL(address).pathname,
      );
      const own = (path: unknown) => new URL(String(path), SITE_URL).href;
      expect(own(alternates?.canonical)).toBe(address);
      expect(own(openGraph?.url)).toBe(address);
    }
  });

  it("pages one Congress's bills with canonical slugged URLs", async () => {
    billFindMany.mockResolvedValue([
      {
        billId: "house_bill-248-119",
        title: "Baby Changing on Board Act",
        currentStatusDate: new Date("2026-09-01T00:00:00Z"),
      },
      {
        billId: "garbage",
        title: "Unparseable",
        currentStatusDate: new Date("2026-09-01T00:00:00Z"),
      },
    ]);
    const res = await get("bills-119-2.xml");
    const xml = await res.text();

    expect(billFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { congressNumber: 119 },
        skip: SITEMAP_PAGE_SIZE,
        take: SITEMAP_PAGE_SIZE,
      }),
    );
    expect(xml).toContain(
      "<url><loc>https://www.govroll.com/bills/119/hr/248-baby-changing-on-board-act</loc><lastmod>2026-09-01T00:00:00.000Z</lastmod></url>",
    );
    // Unparseable billIds would all collapse to /bills — skipped.
    expect(xml.match(/<url>/g)).toHaveLength(1);
  });

  it("maps bills-unknown to bills with no congressNumber", async () => {
    billFindMany.mockResolvedValue([]);
    const res = await get("bills-unknown-1.xml");
    expect(billFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { congressNumber: null } }),
    );
    // Empty page → 404 rather than an empty urlset.
    expect(res.status).toBe(404);
  });

  it("404s unknown names without touching the DB", async () => {
    const res = await get("bills-119.xml");
    expect(res.status).toBe(404);
    expect(billFindMany).not.toHaveBeenCalled();
  });

  it("returns an uncacheable 503 when the DB fails", async () => {
    billFindMany.mockRejectedValue(new Error("db down"));
    const res = await get("bills-119-1.xml");
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
