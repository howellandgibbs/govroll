import { describe, expect, it } from "vitest";

import { buildReaderSections } from "./reader-sections";

const FULL_TEXT = [
  "Section 1. Short title\nThis Act may be cited as the Test Act.",
  "Section 2. Definitions > (a) In general\nIn this Act:",
].join("\n\n");

describe("buildReaderSections", () => {
  it("sends only the fields the reader reads", () => {
    // Every field is serialized into the page's RSC payload for every
    // section, so the parser's sectionRef stays server-side and a missing
    // caption is omitted rather than sent as null.
    const sections = buildReaderSections(FULL_TEXT, null);
    expect(sections).toEqual([
      {
        heading: "Section 1. Short title",
        content: "This Act may be cited as the Test Act.",
        slug: "sec-1-short-title",
        depth: 1,
      },
      {
        heading: "Section 2. Definitions > (a) In general",
        content: "In this Act:",
        slug: "sec-2-definitions--a-in-general",
        depth: 2,
      },
    ]);
    expect(JSON.stringify(sections)).not.toContain("sectionRef");
    expect(JSON.stringify(sections)).not.toContain("caption");
  });

  it("attaches a stored caption by slug", () => {
    const sections = buildReaderSections(FULL_TEXT, [
      { sectionId: "sec-1-short-title", caption: "Names the Act." },
    ]);
    expect(sections[0].caption).toBe("Names the Act.");
    expect("caption" in sections[1]).toBe(false);
  });
});
