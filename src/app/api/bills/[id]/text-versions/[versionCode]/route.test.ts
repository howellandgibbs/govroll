import { gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirstMock = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { billTextVersion: { findFirst: findFirstMock } },
}));
vi.mock("@/lib/error-reporting", () => ({ reportError: vi.fn() }));

const { GET } = await import("./route");

const FULL_TEXT = [
  "Section 1. Short title\nThis Act may be cited as the Test Act.",
  "Section 2. Definitions > (a) In general\nIn this Act:",
  "Section 3. Funding\nThere are authorized to be appropriated such sums.",
].join("\n\n");

function call(query = "", headers: Record<string, string> = {}) {
  return GET(
    new Request(`http://localhost/api/bills/7/text-versions/enr${query}`, {
      headers,
    }),
    { params: Promise.resolve({ id: "7", versionCode: "enr" }) },
  );
}

beforeEach(() => {
  findFirstMock.mockReset();
  findFirstMock.mockResolvedValue({
    id: 11,
    versionCode: "enr",
    versionType: "Enrolled Bill",
    versionDate: new Date("2025-12-18T00:00:00.000Z"),
    isSubstantive: true,
    fullText: FULL_TEXT,
    sectionCaptions: null,
  });
});

describe("GET /api/bills/[id]/text-versions/[versionCode]", () => {
  it("returns every section and whole-version stats", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.version.versionCode).toBe("enr");
    expect(body.stats).toEqual({
      sectionCount: 3,
      wordCount: 20,
      topLevelCount: 2,
    });
    expect(body.sections.map((s: { slug: string }) => s.slug)).toEqual([
      "sec-1-short-title",
      "sec-2-definitions--a-in-general",
      "sec-3-funding",
    ]);
  });

  it("?from= returns the sections after the ones the page rendered", async () => {
    const body = await (await call("?from=2")).json();
    // Stats still describe the whole version, so the client can check
    // the indexes still line up before appending.
    expect(body.stats.sectionCount).toBe(3);
    expect(body.sections.map((s: { slug: string }) => s.slug)).toEqual([
      "sec-3-funding",
    ]);
  });

  it("?from= past the end returns no sections", async () => {
    const body = await (await call("?from=9")).json();
    expect(body.sections).toEqual([]);
  });

  it.each(["-1", "1.5", "abc"])("rejects ?from=%s", async (from) => {
    const res = await call(`?from=${from}`);
    expect(res.status).toBe(400);
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("gzips the JSON when the client accepts it", async () => {
    // Next doesn't compress route handler bodies, and a long bill's
    // sections run to megabytes, so the route does it.
    const longText = Array.from(
      { length: 40 },
      (_, i) => `Section ${i + 1}. Part ${i + 1}\nThe Secretary shall act.`,
    ).join("\n\n");
    findFirstMock.mockResolvedValue({
      id: 11,
      versionCode: "enr",
      versionType: "Enrolled Bill",
      versionDate: new Date("2025-12-18T00:00:00.000Z"),
      isSubstantive: true,
      fullText: longText,
      sectionCaptions: null,
    });

    const res = await call("?from=1", { "accept-encoding": "gzip, br" });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
    const body = JSON.parse(
      gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8"),
    );
    expect(body.stats.sectionCount).toBe(40);
    expect(body.sections).toHaveLength(39);

    const plain = await call("?from=1");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect((await plain.json()).sections).toHaveLength(39);
  });

  it("404s a version without text", async () => {
    findFirstMock.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });
});
