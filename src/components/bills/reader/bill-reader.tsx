"use client";

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ExternalLink } from "lucide-react";

import { SectionRenderer } from "./section-renderer";
import { CollapsibleTopSection } from "./collapsible-top-section";
import { ExpandCollapseAll } from "./expand-collapse-all";
import { DeepLinkScroller } from "./deep-link-scroller";
import { ScrollSpyProvider } from "./scroll-spy";
import { StickyBreadcrumb } from "./sticky-breadcrumb";
import { OutlineRail } from "./outline-rail";
import { SelectionPopover } from "./selection-popover";
import { ReaderInteractive } from "./reader-interactive";
import { ReaderHeaderMeta } from "./reader-header-meta";
import { congressGovBillTextUrl } from "@/lib/bills/url";
import { readingMinutes, shouldAutoExpand } from "@/lib/bills/reader-stats";
import type {
  ReaderBillMeta,
  ReaderSection,
  ReaderStats,
  ReaderVersionListEntry,
  ReaderVersionMeta,
} from "./reader-types";

/** `/api/bills/[id]/text-versions/[versionCode]` response body. */
interface VersionResponse {
  version: Omit<ReaderVersionMeta, "versionDate"> & { versionDate: string };
  stats: ReaderStats;
  sections: ReaderSection[];
}

async function fetchVersion(
  billId: number,
  versionCode: string,
  from: number,
  signal?: AbortSignal,
): Promise<VersionResponse> {
  const query = from > 0 ? `?from=${from}` : "";
  const res = await fetch(
    `/api/bills/${billId}/text-versions/${encodeURIComponent(versionCode)}${query}`,
    { signal },
  );
  if (!res.ok) throw new Error(`text version fetch failed: ${res.status}`);
  return (await res.json()) as VersionResponse;
}

/**
 * Client shell for the bill reader.
 *
 * The RSC page server-renders the *latest* text-bearing version into this
 * component's initial props, so the bill text is in the initial HTML (SEO).
 * For a long bill that is only the opening sections (see
 * `FIRST_RENDER_TEXT_BUDGET`): `initialStats` describes the whole version,
 * and after hydration this component fetches the remaining sections from
 * `/api/bills/[id]/text-versions/[versionCode]?from=` and appends them.
 * The outline, scroll-spy and deep links all follow `sections`, so they
 * fill in when the rest arrives.
 *
 * Version switching (`?v=`) and the section deep link (`?section=`) are
 * handled here on the client:
 *   - The version picker fetches the chosen version's sections from
 *     `/api/bills/[id]/text-versions/[versionCode]` and swaps them in,
 *     pushing the URL so it stays shareable and the back button steps
 *     through versions — all without a server round-trip.
 *   - A `?v=` present on first load (a shared older-version link) is read
 *     on mount and fetched, since the server rendered the latest.
 *   - `?section=` is read client-side by <DeepLinkScroller>.
 */
export function BillReader({
  bill,
  initialVersion,
  availableVersions,
  initialSections,
  initialStats,
  latestVersionCode,
}: {
  bill: ReaderBillMeta;
  initialVersion: ReaderVersionMeta;
  availableVersions: ReaderVersionListEntry[];
  /** The sections the server rendered: all of them, or the opening ones. */
  initialSections: ReaderSection[];
  /** Whole-version figures, including sections not yet loaded. */
  initialStats: ReaderStats;
  /** versionCode of the server-rendered latest version — the canonical
   *  URL carries no `?v=`, every other version does. */
  latestVersionCode: string;
}) {
  const [sections, setSections] = useState(initialSections);
  const [stats, setStats] = useState(initialStats);
  const [version, setVersion] = useState(initialVersion);
  const [loadingVersionCode, setLoadingVersionCode] = useState<string | null>(
    null,
  );
  // Which version `sections` holds, readable from async callbacks without
  // re-subscribing them on every switch.
  const shownVersionCode = useRef(initialVersion.versionCode);
  const [restFailed, setRestFailed] = useState(false);
  const [restAttempt, setRestAttempt] = useState(0);
  const complete = sections.length >= stats.sectionCount;

  const loadVersion = useCallback(
    async (versionCode: string, pushHistory: boolean) => {
      if (versionCode === version.versionCode) return;
      setLoadingVersionCode(versionCode);
      try {
        const data = await fetchVersion(bill.id, versionCode, 0);
        shownVersionCode.current = versionCode;
        setSections(data.sections);
        setStats(data.stats);
        setVersion({
          ...data.version,
          versionDate: new Date(data.version.versionDate),
        });

        if (pushHistory) {
          // Keep the URL shareable + back/forward-navigable without a
          // server round-trip. Latest is the canonical URL (no ?v=).
          const url = new URL(window.location.href);
          if (versionCode === latestVersionCode) {
            url.searchParams.delete("v");
          } else {
            url.searchParams.set("v", versionCode);
          }
          // The deep-link anchor is version-specific; drop it on a switch.
          url.searchParams.delete("section");
          window.history.pushState(null, "", url);
        }
      } catch {
        // Leave the current version in place on failure — the reader stays
        // usable and the picker re-enables in `finally`.
      } finally {
        setLoadingVersionCode(null);
      }
    },
    [bill.id, latestVersionCode, version.versionCode],
  );

  // The rest of a long bill: the server rendered the opening sections, so
  // fetch the remainder once hydrated and append it. Rendered in a
  // transition so thousands of new sections don't block input. A version
  // switch mid-flight aborts it (cleanup on `version.versionCode`).
  useEffect(() => {
    if (complete) return;
    const versionCode = version.versionCode;
    const from = sections.length;
    const expectedTotal = stats.sectionCount;
    const controller = new AbortController();
    (async () => {
      let data = await fetchVersion(
        bill.id,
        versionCode,
        from,
        controller.signal,
      );
      // The stored text changed since the page rendered (a re-ingest or a
      // parser change in a deploy), so the indexes no longer line up:
      // replace the whole version instead of appending.
      const aligned = data.stats.sectionCount === expectedTotal;
      if (!aligned) {
        data = await fetchVersion(bill.id, versionCode, 0, controller.signal);
      }
      if (shownVersionCode.current !== versionCode) return;
      startTransition(() => {
        setSections((prev) =>
          aligned ? [...prev.slice(0, from), ...data.sections] : data.sections,
        );
        setStats(data.stats);
      });
    })().catch(() => {
      if (!controller.signal.aborted) setRestFailed(true);
    });
    return () => controller.abort();
  }, [
    bill.id,
    complete,
    restAttempt,
    sections.length,
    stats.sectionCount,
    version.versionCode,
  ]);

  // A `?v=` on first load points at a non-latest version (the server
  // rendered the latest), so fetch and swap it in once on mount.
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("v");
    if (requested && requested !== latestVersionCode) {
      void loadVersion(requested, false);
    }
    // Mount-only: re-running on loadVersion identity would re-fetch on
    // every successful swap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Back/forward through version history: re-load whatever `?v=` the URL
  // now carries (or the latest when it's gone).
  useEffect(() => {
    function onPopState() {
      const requested =
        new URLSearchParams(window.location.search).get("v") ??
        latestVersionCode;
      void loadVersion(requested, false);
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [loadVersion, latestVersionCode]);

  const slugsInOrder = useMemo(() => sections.map((s) => s.slug), [sections]);
  const outlineEntries = useMemo(
    () =>
      sections.map((s) => ({
        slug: s.slug,
        heading: s.heading,
        depth: s.depth,
        caption: s.caption,
      })),
    [sections],
  );
  const breadcrumbSections = useMemo(
    () => sections.map((s) => ({ slug: s.slug, heading: s.heading })),
    [sections],
  );
  const groups = useMemo(() => groupByTopLevel(sections), [sections]);
  const minutes = readingMinutes(stats);
  const autoExpandAll = shouldAutoExpand(stats);

  const congressGovUrl = congressGovBillTextUrl({ billId: bill.billId });

  return (
    <ScrollSpyProvider slugsInOrder={slugsInOrder}>
      <DeepLinkScroller ready={complete} />
      <SelectionPopover billId={bill.id} sections={breadcrumbSections} />

      <ReaderInteractive
        billId={bill.id}
        outlineEntries={outlineEntries}
        congressGovUrl={congressGovUrl}
      >
        <div className="bill-prose-page min-h-screen">
          <StickyBreadcrumb
            bill={{ billId: bill.billId, title: bill.title }}
            headline={bill.headline}
            sections={breadcrumbSections}
          />

          <div className="mx-auto flex max-w-[1280px] gap-8 px-4 sm:px-6 lg:gap-12">
            <OutlineRail
              entries={outlineEntries}
              congressGovUrl={congressGovUrl}
            />

            <main
              id="bill-reader-main"
              className="max-w-[72ch] min-w-0 flex-1 pt-6 pb-32 sm:pt-8 lg:pb-24"
            >
              <ReaderHeaderMeta
                bill={bill}
                version={version}
                availableVersions={availableVersions}
                sectionCount={stats.sectionCount}
                readingMinutes={minutes}
                onVersionChange={(code) => loadVersion(code, true)}
                pending={loadingVersionCode !== null}
                expandCollapseSlot={
                  // Keyed by section count so it re-subscribes to the
                  // <details> groups that arrive with the rest of the bill.
                  groups.length > 1 ? (
                    <ExpandCollapseAll key={sections.length} />
                  ) : null
                }
              />

              <article
                className="bill-prose"
                aria-label={`Full text of ${bill.headline}`}
              >
                {groups.map((group) => {
                  if (!group.head) {
                    // Orphans: subsections before any depth-1 heading.
                    // Rare, but render flat so content isn't lost.
                    return group.body.map((section) => (
                      <SectionRenderer key={section.slug} section={section} />
                    ));
                  }
                  return (
                    <CollapsibleTopSection
                      key={group.head.slug}
                      head={group.head}
                      body={group.body}
                      defaultOpen={autoExpandAll}
                    />
                  );
                })}
              </article>

              {complete ? null : (
                <RestOfBillNotice
                  shown={sections.length}
                  total={stats.sectionCount}
                  failed={restFailed}
                  onRetry={() => {
                    setRestFailed(false);
                    setRestAttempt((n) => n + 1);
                  }}
                  congressGovUrl={congressGovUrl}
                />
              )}

              {congressGovUrl && (
                <SourceFooter congressGovUrl={congressGovUrl} />
              )}
            </main>
          </div>
        </div>
      </ReaderInteractive>
    </ScrollSpyProvider>
  );
}

/**
 * Shown under a long bill's text until the sections the server didn't
 * render have loaded. Without JavaScript it stays put, so it says where
 * the full text is rather than promising it will appear.
 */
function RestOfBillNotice({
  shown,
  total,
  failed,
  onRetry,
  congressGovUrl,
}: {
  shown: number;
  total: number;
  failed: boolean;
  onRetry: () => void;
  congressGovUrl: string | null;
}) {
  return (
    <div
      role="status"
      className="text-ink-muted bill-prose-meta border-rule mt-8 border-t pt-4 text-sm"
    >
      <p>
        Showing the first {shown.toLocaleString("en-US")} of{" "}
        {total.toLocaleString("en-US")} sections.{" "}
        {failed ? (
          <>
            The rest didn&apos;t load.{" "}
            <button
              type="button"
              onClick={onRetry}
              className="hover:text-ink underline underline-offset-2"
            >
              Try again
            </button>
          </>
        ) : (
          "Loading the rest…"
        )}
      </p>
      {congressGovUrl && (
        <p className="mt-1">
          The full text is also on{" "}
          <SourceFooterLink href={congressGovUrl} label="Congress.gov" />.
        </p>
      )}
    </div>
  );
}

/**
 * End-of-article attribution. The most important "Source" placement —
 * when a reader finishes the bill text and asks "where did this come
 * from?", the answer is right there in reading-flow order. The rail
 * Sources block is the always-visible counterpart for in-flight
 * verification.
 */
function SourceFooter({ congressGovUrl }: { congressGovUrl: string }) {
  return (
    <footer
      aria-label="Bill text source"
      className="text-ink-muted bill-prose-meta border-rule mt-12 border-t pt-4 text-xs"
    >
      <p>
        Source: <SourceFooterLink href={congressGovUrl} label="Congress.gov" />
      </p>
    </footer>
  );
}

function SourceFooterLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="hover:text-ink inline-flex items-center gap-1 underline underline-offset-2"
    >
      {label}
      <ExternalLink className="h-3 w-3" aria-hidden="true" />
      <span className="sr-only">(opens in new tab)</span>
    </a>
  );
}

interface TopLevelGroup {
  /** The depth-1 "head" section. May be null only when the bill begins
   *  with deeper sections before any depth-1 heading — a parser quirk
   *  we tolerate rather than lose content over. */
  head: ReaderSection | null;
  /** Every subsequent section (any depth ≥ 2, plus any depth-1 content
   *  split across a single logical group isn't supported — each depth-1
   *  starts a new group). */
  body: ReaderSection[];
}

/**
 * Walk the flat section list and partition it into top-level groups.
 * A new group starts at every depth-1 section; subsequent deeper
 * sections get attached to the most recent top-level until the next
 * depth-1 arrives.
 */
function groupByTopLevel(sections: ReaderSection[]): TopLevelGroup[] {
  const groups: TopLevelGroup[] = [];
  for (const section of sections) {
    if (section.depth === 1) {
      groups.push({ head: section, body: [] });
    } else if (groups.length > 0) {
      groups[groups.length - 1].body.push(section);
    } else {
      // Orphan (no depth-1 ancestor yet). Rare; keep content visible.
      groups.push({ head: null, body: [section] });
    }
  }
  return groups;
}
