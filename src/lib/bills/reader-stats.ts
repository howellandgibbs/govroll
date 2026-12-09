import type {
  ReaderSection,
  ReaderStats,
} from "@/components/bills/reader/reader-types";

/**
 * Pure helpers shared by the reader page (server), the version API route,
 * and the client `<BillReader>`. Kept apart from `reader-sections.ts` so the
 * client bundle doesn't pull in the bill-text parser.
 */

/**
 * How much bill text the reader page server-renders before handing off to
 * the client, in characters of section heading + body.
 *
 * Anything React hydrates travels twice — once as HTML and once in the
 * inline RSC payload — so a long bill cost several times its own text per
 * page view: H.R. 1 (119th), 2.1M characters, was a 10.9 MB page (690 KB
 * gzipped), and scrapers sweeping every reader page paid that in full. Past this
 * budget the page renders the first sections only and `<BillReader>`
 * fetches the rest from the version API after hydration, as JSON sent
 * once. ~20k characters is roughly 3,000 words — the reader's own
 * "short bill" line in `shouldAutoExpand` — so it reaches far below the
 * fold and covers the bill's opening sections for search engines.
 */
export const FIRST_RENDER_TEXT_BUDGET = 20_000;

/**
 * Bills up to this much text render in full: splitting off a small
 * remainder would cost an extra request to save a few kilobytes.
 */
export const FULL_RENDER_TEXT_LIMIT = 30_000;

function sectionTextLength(s: ReaderSection): number {
  return s.heading.length + s.content.length;
}

/**
 * Number of leading sections the page should server-render: all of them
 * for bills up to `FULL_RENDER_TEXT_LIMIT`, otherwise the shortest prefix
 * that reaches `FIRST_RENDER_TEXT_BUDGET` (always at least one section).
 */
export function firstRenderSectionCount(
  sections: ReaderSection[],
  budget: number = FIRST_RENDER_TEXT_BUDGET,
  fullRenderLimit: number = FULL_RENDER_TEXT_LIMIT,
): number {
  let total = 0;
  for (const s of sections) total += sectionTextLength(s);
  if (total <= fullRenderLimit) return sections.length;

  let used = 0;
  for (let i = 0; i < sections.length; i++) {
    used += sectionTextLength(sections[i]);
    if (used >= budget) return i + 1;
  }
  return sections.length;
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export function readerStats(sections: ReaderSection[]): ReaderStats {
  let wordCount = 0;
  let topLevelCount = 0;
  for (const s of sections) {
    wordCount += countWords(s.content);
    if (s.depth === 1) topLevelCount += 1;
  }
  return { sectionCount: sections.length, wordCount, topLevelCount };
}

/**
 * Rough reading-time estimate. ~250 words/min is the conventional
 * average; legal text reads slower, but this is an orientation cue,
 * not a budget.
 */
export function readingMinutes(stats: ReaderStats): number {
  return Math.max(1, Math.round(stats.wordCount / 250));
}

/**
 * Short bills read better fully expanded — the scroll cost is trivial
 * and readers see the whole thing at once. Long bills collapse by
 * default so the page doesn't feel overwhelming; the summary rail and
 * the AI captions on each collapsed group give readers enough to pick
 * what to expand.
 *
 * Thresholds: ≤12 groups OR ≤3,000 words of body text. Either of those
 * tends to mean the bill fits in a few screens at normal reading speed.
 */
export function shouldAutoExpand(stats: ReaderStats): boolean {
  if (stats.topLevelCount <= 12) return true;
  return stats.wordCount <= 3000;
}
