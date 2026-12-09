import { describe, expect, it } from "vitest";

import type { ReaderSection } from "@/components/bills/reader/reader-types";
import {
  FIRST_RENDER_TEXT_BUDGET,
  FULL_RENDER_TEXT_LIMIT,
  firstRenderSectionCount,
  readerStats,
  readingMinutes,
  shouldAutoExpand,
} from "./reader-stats";

/** A section whose heading + content come to exactly `chars` characters. */
function section(i: number, chars: number, depth = 2): ReaderSection {
  const heading = `S${i}`;
  return {
    heading,
    content: "x".repeat(chars - heading.length),
    slug: `s-${i}`,
    depth,
  };
}

function sections(count: number, charsEach: number): ReaderSection[] {
  return Array.from({ length: count }, (_, i) => section(i, charsEach));
}

describe("firstRenderSectionCount", () => {
  it("renders a bill up to the full-render limit in full", () => {
    // 30 × 1,000 = exactly FULL_RENDER_TEXT_LIMIT.
    const all = sections(30, 1_000);
    expect(
      all.reduce((n, s) => n + s.heading.length + s.content.length, 0),
    ).toBe(FULL_RENDER_TEXT_LIMIT);
    expect(firstRenderSectionCount(all)).toBe(30);
  });

  it("cuts a longer bill at the first section that reaches the budget", () => {
    const all = sections(100, 1_000);
    // 20 sections × 1,000 chars reach the 20,000-char budget exactly.
    expect(FIRST_RENDER_TEXT_BUDGET).toBe(20_000);
    expect(firstRenderSectionCount(all)).toBe(20);
  });

  it("includes the section that crosses the budget", () => {
    const all = sections(100, 1_500);
    // 13 × 1,500 = 19,500 < 20,000; the 14th crosses it.
    expect(firstRenderSectionCount(all)).toBe(14);
  });

  it("always renders at least one section", () => {
    const all = [section(0, 50_000), section(1, 10)];
    expect(firstRenderSectionCount(all)).toBe(1);
  });

  it("handles an empty list", () => {
    expect(firstRenderSectionCount([])).toBe(0);
  });

  it("takes custom limits", () => {
    expect(firstRenderSectionCount(sections(10, 100), 250, 500)).toBe(3);
  });
});

describe("readerStats", () => {
  it("counts sections, body words and top-level sections", () => {
    const stats = readerStats([
      {
        heading: "Section 1. A",
        content: "one two  three",
        slug: "a",
        depth: 1,
      },
      {
        heading: "Section 1. A > (a)",
        content: " four\nfive ",
        slug: "b",
        depth: 2,
      },
      { heading: "Section 2. B", content: "", slug: "c", depth: 1 },
    ]);
    expect(stats).toEqual({ sectionCount: 3, wordCount: 5, topLevelCount: 2 });
  });
});

describe("readingMinutes", () => {
  it("rounds at 250 words a minute, never below one", () => {
    expect(
      readingMinutes({ sectionCount: 1, wordCount: 0, topLevelCount: 1 }),
    ).toBe(1);
    expect(
      readingMinutes({ sectionCount: 1, wordCount: 1_000, topLevelCount: 1 }),
    ).toBe(4);
  });
});

describe("shouldAutoExpand", () => {
  it("expands bills with up to 12 top-level sections", () => {
    expect(
      shouldAutoExpand({
        sectionCount: 99,
        wordCount: 50_000,
        topLevelCount: 12,
      }),
    ).toBe(true);
  });

  it("expands short bills with many top-level sections", () => {
    expect(
      shouldAutoExpand({
        sectionCount: 40,
        wordCount: 3_000,
        topLevelCount: 40,
      }),
    ).toBe(true);
  });

  it("collapses long bills with many top-level sections", () => {
    expect(
      shouldAutoExpand({
        sectionCount: 40,
        wordCount: 3_001,
        topLevelCount: 13,
      }),
    ).toBe(false);
  });
});
