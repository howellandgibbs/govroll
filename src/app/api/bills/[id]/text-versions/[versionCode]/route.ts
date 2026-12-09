import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { buildReaderSections } from "@/lib/bills/reader-sections";
import { readerStats } from "@/lib/bills/reader-stats";
import { reportError } from "@/lib/error-reporting";
import { READER_CACHE } from "@/lib/edge-cache";

const gzipAsync = promisify(gzip);

/** Below this a gzip round costs more than it saves. */
const GZIP_MIN_BYTES = 1024;

/**
 * JSON response, gzipped when the client accepts it. Next compresses
 * rendered pages but not route handler bodies, and this route returns
 * a long bill's sections — 3 MB of JSON for H.R. 1 (119th) that gzips
 * to ~270 KB. Cloud Run bills the bytes it sends to Cloudflare, so the
 * compression has to happen here, not at the edge.
 *
 * Cached at Cloudflare like the reader page itself (src/lib/edge-cache.ts):
 * the body is the same for every visitor, and the rest of the largest bill
 * is still ~1 MB gzipped, so without the cache every reader of a long bill
 * would cost Cloud Run that much egress. Only successful responses carry
 * the header; errors go out without it, and the cache rule bypasses those.
 * src/proxy.ts keeps this route out of the session refresh, so no response
 * here can carry a visitor's Set-Cookie.
 */
async function sectionsJson(request: Request, body: unknown) {
  const json = JSON.stringify(body);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Vary: "Accept-Encoding",
    ...Object.fromEntries(READER_CACHE.map(({ key, value }) => [key, value])),
  };
  const acceptsGzip = /\bgzip\b/i.test(
    request.headers.get("accept-encoding") ?? "",
  );
  if (!acceptsGzip || json.length < GZIP_MIN_BYTES) {
    return new Response(json, { headers });
  }
  headers["Content-Encoding"] = "gzip";
  return new Response(new Uint8Array(await gzipAsync(json)), { headers });
}

/**
 * Returns one bill text version's rendered sections + meta for the reader.
 *
 * Two callers:
 *   - The client-side version switcher (`?v=`). The reader page renders
 *     only the *latest* version; selecting an older one in the picker
 *     fetches it here and swaps it in. Non-latest versions are never
 *     canonical (canonical = latest), so they needn't be in the server HTML.
 *   - The rest of a long bill. The page server-renders only the first
 *     sections past `FIRST_RENDER_TEXT_BUDGET`, and `<BillReader>` fetches
 *     the remainder here with `?from=<count already rendered>`.
 *
 * `stats` always describes the whole version; `sections` starts at `from`.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; versionCode: string }> },
) {
  const { id, versionCode } = await params;
  const billId = parseInt(id);
  if (Number.isNaN(billId)) {
    return NextResponse.json({ error: "Invalid bill id" }, { status: 400 });
  }
  const fromParam = new URL(request.url).searchParams.get("from");
  const from = fromParam === null ? 0 : Number(fromParam);
  if (!Number.isSafeInteger(from) || from < 0) {
    return NextResponse.json({ error: "Invalid from" }, { status: 400 });
  }

  try {
    // (billId, versionCode) is unique; the fullText guard mirrors the
    // reader page so we never hand back a text-less version row.
    const version = await prisma.billTextVersion.findFirst({
      where: { billId, versionCode, fullText: { not: null } },
      select: {
        id: true,
        versionCode: true,
        versionType: true,
        versionDate: true,
        isSubstantive: true,
        fullText: true,
        sectionCaptions: true,
      },
    });

    if (!version?.fullText) {
      return NextResponse.json({ error: "Version not found" }, { status: 404 });
    }

    const sections = buildReaderSections(
      version.fullText,
      version.sectionCaptions,
    );
    if (sections.length === 0) {
      return NextResponse.json(
        { error: "Version has no readable text" },
        { status: 404 },
      );
    }

    return await sectionsJson(request, {
      version: {
        id: version.id,
        versionCode: version.versionCode,
        versionType: version.versionType,
        versionDate: version.versionDate,
        isSubstantive: version.isSubstantive,
      },
      stats: readerStats(sections),
      sections: from > 0 ? sections.slice(from) : sections,
    });
  } catch (error) {
    reportError(error, {
      route: "GET /api/bills/[id]/text-versions/[versionCode]",
      billId,
    });
    return NextResponse.json(
      { error: "Failed to load version" },
      { status: 500 },
    );
  }
}
