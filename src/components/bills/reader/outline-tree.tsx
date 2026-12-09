"use client";

import { useEffect, useRef } from "react";

import { useScrollSpy } from "./scroll-spy";

/**
 * Flat-rendered, indented-by-depth list of bill sections. Used by both
 * the desktop `<OutlineRail>` (sticky left sidebar) and the (Day 9)
 * mobile `<OutlineSheet>` bottom sheet — same data, different chrome.
 *
 * Highlights the active section via `useScrollSpy` and auto-scrolls
 * itself to keep the active row visible as the user reads. Click on
 * any row scrolls the page to that section (uses native anchor scroll
 * via `<a href="#slug">` — `scroll-margin-top` on the section keeps
 * the heading clear of the sticky breadcrumb).
 *
 * Visual hierarchy:
 *   - Depth 1 entries render at full prominence (the top-level
 *     Section / Title / Division rows).
 *   - Depth ≥ 2 entries indent progressively, with a faint left
 *     guide line that matches the body reader's tree guide so the
 *     sidebar and the article share the same mental model.
 *   - Marker-only entries (bare `(1)`, `(A)`) render dimmer and
 *     smaller — they're navigation anchors, not content landmarks.
 *
 * All of that styling lives in globals.css (`.reader-outline`), keyed by
 * `data-depth`, `data-marker` and `aria-current`, not in per-row utility
 * classes and inline styles: a long bill has thousands of rows, and
 * ~300 bytes of repeated class and style strings per row made the
 * outline a third of the reader page's HTML.
 */
export interface OutlineEntry {
  slug: string;
  heading: string;
  depth: number;
  caption?: string;
}

export function OutlineTree({
  entries,
  className,
  onItemClick,
}: {
  entries: OutlineEntry[];
  className?: string;
  /** Called after a row is clicked. Mobile use case: the outline
   *  bottom sheet uses this to auto-close after the user picks a
   *  destination so the section they jumped to is visible. */
  onItemClick?: () => void;
}) {
  const { activeSlug } = useScrollSpy();
  const activeRowRef = useRef<HTMLAnchorElement | null>(null);

  useEffect(() => {
    activeRowRef.current?.scrollIntoView({
      block: "nearest",
      behavior: "auto",
    });
  }, [activeSlug]);

  return (
    <nav aria-label="Bill outline" className={className}>
      <ol className="reader-outline">
        {entries.map((entry) => {
          const isActive = entry.slug === activeSlug;
          const lastSegment = lastSegmentOf(entry.heading);
          const isMarkerOnly =
            entry.depth >= 2 && /^\([^)]+\)\s*$/.test(lastSegment);

          return (
            <li
              key={entry.slug}
              // Indent steps stop at depth 5 so deep clauses don't run off
              // the 280px rail.
              data-depth={Math.min(entry.depth, 5)}
              data-marker={isMarkerOnly ? "" : undefined}
            >
              <a
                ref={isActive ? activeRowRef : undefined}
                href={`#${entry.slug}`}
                // Also draws the gold "you are here" bar (globals.css).
                aria-current={isActive ? "true" : undefined}
                onClick={onItemClick}
              >
                <span>{lastSegment}</span>
                {entry.caption ? (
                  <span className="reader-outline-caption">
                    {entry.caption}
                  </span>
                ) : null}
              </a>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/**
 * Show the deepest path segment as the visible label. Full path is
 * available in the breadcrumb when the section is active; the rail
 * showing every segment of every depth wastes horizontal space.
 */
function lastSegmentOf(heading: string): string {
  const parts = heading.split(" > ");
  return (parts[parts.length - 1] ?? heading).trim();
}
