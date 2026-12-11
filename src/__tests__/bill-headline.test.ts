import { describe, it, expect } from "vitest";
import {
  pickBillHeadline,
  extractHeadlineFromSummary,
  synthesizeAmendmentHeadline,
  synthesizeRuleHeadline,
} from "@/lib/bill-headline";
import type { BillSummary } from "@/types";

type HeadlineInput = Pick<
  BillSummary,
  "title" | "popularTitle" | "shortTitle" | "displayTitle" | "shortText"
> & { aiShortDescription?: string | null };

function input(overrides: Partial<HeadlineInput>): HeadlineInput {
  return {
    title: "Default title",
    popularTitle: null,
    shortTitle: null,
    displayTitle: null,
    shortText: null,
    aiShortDescription: null,
    ...overrides,
  };
}

describe("extractHeadlineFromSummary", () => {
  it("strips a 'This bill' opener and capitalizes the verb", () => {
    expect(extractHeadlineFromSummary("This bill renames a post office.")).toBe(
      "Renames a post office.",
    );
  });

  it("strips 'This joint resolution' opener", () => {
    expect(
      extractHeadlineFromSummary(
        "This joint resolution nullifies Public Land Order 7917.",
      ),
    ).toBe("Nullifies Public Land Order 7917.");
  });

  it("strips 'This resolution' opener", () => {
    expect(
      extractHeadlineFromSummary(
        "This resolution expresses support for working families.",
      ),
    ).toBe("Expresses support for working families.");
  });

  it("returns only the first sentence", () => {
    const summary =
      "This bill amends section 5. It also adds a new requirement for reporting.";
    expect(extractHeadlineFromSummary(summary)).toBe("Amends section 5.");
  });

  it("truncates with ellipsis at a word boundary when the first sentence is too long", () => {
    const longSummary =
      "This joint resolution nullifies Public Land Order 7917, which withdrew approximately 225,504 acres of National Forest System lands in Cook, Lake, and Saint Louis Counties from various forms of disposition";
    const result = extractHeadlineFromSummary(longSummary)!;
    expect(result.length).toBeLessThanOrEqual(141);
    expect(result.endsWith("…")).toBe(true);
    // Verify we cut at a word boundary by checking the trailing word is a
    // complete word from the source (i.e. we didn't slice through "Counties"
    // and end up with "Coun…").
    const lastWord = result.slice(0, -1).trim().split(/\s+/).pop()!;
    expect(longSummary).toContain(` ${lastWord} `);
  });

  it("returns null for very short input after stripping", () => {
    expect(extractHeadlineFromSummary("This bill x.")).toBeNull();
  });

  it("works without a leading 'This' opener", () => {
    expect(
      extractHeadlineFromSummary(
        "Authorizes appropriations for fiscal year 2026.",
      ),
    ).toBe("Authorizes appropriations for fiscal year 2026.");
  });
});

describe("pickBillHeadline", () => {
  it("uses popularTitle when present", () => {
    const out = pickBillHeadline(
      input({
        popularTitle: "CHIPS Act",
        shortTitle: "Creating Helpful Incentives Act",
        displayTitle: "An Act to do something",
        title: "An Act to provide for semiconductor manufacturing",
        shortText: "This bill provides incentives.",
      }),
    );
    expect(out.headline).toBe("CHIPS Act");
    expect(out.secondary).toBe("This bill provides incentives.");
    expect(out.officialTitle).toBeNull();
  });

  it("falls back to shortTitle when no popularTitle", () => {
    const out = pickBillHeadline(
      input({
        shortTitle: "ALERT Act",
        title: "An Act to require ADS-B compliance, and for other purposes",
        shortText: "This bill addresses aviation safety.",
      }),
    );
    expect(out.headline).toBe("ALERT Act");
    expect(out.secondary).toBe("This bill addresses aviation safety.");
    expect(out.officialTitle).toBeNull();
  });

  it("uses displayTitle when distinct from title and not procedural", () => {
    const out = pickBillHeadline(
      input({
        title: "An Act to do XYZ, and for other purposes",
        displayTitle: "Some Friendly Display Name",
        shortText: "Summary here.",
      }),
    );
    expect(out.headline).toBe("Some Friendly Display Name");
    expect(out.officialTitle).toBeNull();
  });

  // Both hold Congress.gov's display title, but the feed refreshes `title`
  // every few hours. After Congress rewrote these two bills whole, the old
  // displayTitle still headed the page.
  it.each([
    ["Epstein Files Transparency Act II", "Responsible Legislating Act"],
    [
      "Further Continuing Appropriations, Legislative Branch, Military Construction and Veterans Affairs, and Extensions Act, 2027",
      "Charlotte Woodward Organ Transplant Discrimination Prevention Act",
    ],
    ["TAS Act", "Tax Court Improvement Act"],
  ])("shows a rewritten bill's new name (%s)", (title, displayTitle) => {
    const out = pickBillHeadline(input({ title, displayTitle }));
    expect(out.headline).toBe(title);
  });

  it("keeps a long act name ahead of the summary", () => {
    const out = pickBillHeadline(
      input({
        title:
          "Commerce, Justice, Science; Energy and Water Development; and Interior and Environment Appropriations Act, 2026",
        shortText: "This bill provides FY2026 appropriations.",
      }),
    );
    expect(out.headline).toMatch(/^Commerce, Justice, Science/);
    expect(out.secondary).toBe("This bill provides FY2026 appropriations.");
  });

  it("still prefers the summary to a long title that only cites an act", () => {
    const out = pickBillHeadline(
      input({
        title:
          "Disapproving the action of the District of Columbia Council in approving the Insurance Regulation Amendment Act of 2024.",
        shortText:
          "This joint resolution nullifies a District of Columbia act.",
      }),
    );
    expect(out.headline).toBe("Nullifies a District of Columbia act.");
  });

  it.each([
    "A bill to amend section 6903 of title 31, United States Code.",
    "To amend section 6903 of title 31, United States Code.",
    "An act to amend section 6903 of title 31, United States Code.",
    "A joint resolution to amend section 6903 of title 31.",
    "(pending refresh)",
  ])("uses displayTitle when the title isn't a name (%s)", (title) => {
    const out = pickBillHeadline(
      input({ title, displayTitle: "Small County PILT Parity Act" }),
    );
    expect(out.headline).toBe("Small County PILT Parity Act");
  });

  it("ignores displayTitle when it equals title", () => {
    const out = pickBillHeadline(
      input({
        title: "Same as display",
        displayTitle: "Same as display",
        shortText: "Summary.",
      }),
    );
    expect(out.headline).toBe("Same as display");
  });

  it("promotes the summary when title starts with 'Providing for'", () => {
    const out = pickBillHeadline(
      input({
        title:
          "Providing for congressional disapproval under chapter 8 of title 5, United States Code, of the rule submitted by the Bureau of Land Management",
        shortText:
          "This joint resolution nullifies Public Land Order 7917, which withdrew approximately 225,504 acres of National Forest System lands.",
      }),
    );
    expect(out.headline).toMatch(/^Nullifies Public Land Order 7917/);
    expect(out.secondary).toBeNull();
    expect(out.officialTitle).toBe(
      "Providing for congressional disapproval under chapter 8 of title 5, United States Code, of the rule submitted by the Bureau of Land Management",
    );
  });

  it("promotes the summary when title is over 100 chars", () => {
    const out = pickBillHeadline(
      input({
        title:
          "To amend the FISA Amendments Act of 2008 to extend the authorities of title VII of the Foreign Intelligence Surveillance Act of 1978 through April 30, 2026, and for other purposes.",
        shortText:
          "This bill extends the authorities of the Foreign Intelligence Surveillance Act through April 30, 2026.",
      }),
    );
    expect(out.headline).toMatch(/^Extends the authorities/);
    expect(out.officialTitle).toContain("FISA Amendments");
  });

  it("promotes the summary when title ends with 'for other purposes'", () => {
    const out = pickBillHeadline(
      input({
        title: "To do XYZ, and for other purposes.",
        shortText: "This bill does XYZ.",
      }),
    );
    expect(out.headline).toBe("Does XYZ.");
    expect(out.officialTitle).toBe("To do XYZ, and for other purposes.");
  });

  it("does not promote summary when title is short and clean", () => {
    const out = pickBillHeadline(
      input({
        title:
          "Expressing support for tax policies that support working families.",
        shortText:
          "This resolution expresses support for tax policies that support working families.",
      }),
    );
    expect(out.headline).toBe(
      "Expressing support for tax policies that support working families.",
    );
    expect(out.officialTitle).toBeNull();
  });

  it("falls back to aiShortDescription when title is procedural and shortText is missing", () => {
    const out = pickBillHeadline(
      input({
        title:
          "To amend the FISA Amendments Act of 2008 to extend the authorities of title VII of the Foreign Intelligence Surveillance Act of 1978 through April 30, 2026, and for other purposes.",
        shortText: null,
        aiShortDescription:
          "This bill extends the surveillance authorities under FISA section 702 by one year, until April 30, 2026.",
      }),
    );
    expect(out.headline).toMatch(/^Extends the surveillance authorities/);
    expect(out.officialTitle).toContain("FISA Amendments Act");
  });

  it("synthesizes a headline from amendment title structure when nothing else is available", () => {
    const out = pickBillHeadline(
      input({
        title:
          "To amend the FISA Amendments Act of 2008 to extend the authorities of title VII of the Foreign Intelligence Surveillance Act of 1978 through April 30, 2026, and for other purposes.",
        shortText: null,
        aiShortDescription: null,
      }),
    );
    expect(out.headline).toMatch(/^Extend the authorities of title VII/);
    expect(out.headline).toMatch(/through April 30, 2026/);
    expect(out.headline).not.toMatch(/and for other purposes/i);
    expect(out.officialTitle).toContain("FISA Amendments Act");
  });

  it("prefers shortText over aiShortDescription when both are available", () => {
    const out = pickBillHeadline(
      input({
        title:
          "To amend the FISA Amendments Act of 2008 to extend the authorities of title VII of the Foreign Intelligence Surveillance Act of 1978 through April 30, 2026, and for other purposes.",
        shortText: "This bill extends FISA Section 702 by one year.",
        aiShortDescription: "This bill does something else entirely.",
      }),
    );
    expect(out.headline).toMatch(/^Extends FISA Section 702/);
  });

  it("falls back to title when title is procedural but no source produces a headline", () => {
    // "Providing for" triggers the procedural branch, but the rest of
    // the chain has nothing to work with: no rule citations, no amend
    // structure, no summary, no AI explainer. The title is short
    // enough to render verbatim, so that's where we land.
    const out = pickBillHeadline(
      input({
        title: "Providing for the establishment of standards.",
        shortText: null,
        aiShortDescription: null,
      }),
    );
    expect(out.headline).toBe("Providing for the establishment of standards.");
    expect(out.officialTitle).toBeNull();
  });

  it("synthesizes 'Rule for H.R. X' for rule resolutions", () => {
    const out = pickBillHeadline(
      input({
        title:
          "Providing for consideration of the bill (H.R. 4690) to amend the Energy Conservation and Production Act, and for other purposes.",
        shortText: null,
      }),
    );
    expect(out.headline).toBe("Rule for H.R. 4690");
    expect(out.secondary).toBeNull();
    expect(out.officialTitle).toContain("H.R. 4690");
  });

  it("synthesizes a multi-bill rule headline with mixed citation types", () => {
    // Real H.Res. 1189-style title — packages 4 separate measures into
    // one rule resolution.
    const out = pickBillHeadline(
      input({
        title:
          "Providing for consideration of the bill (H.R. 4690) to amend the Energy Conservation and Production Act, and for other purposes; providing for consideration of the resolution (H. Res. 1182) expressing support for rural communities; providing for consideration of the bill (H.R. 1897) to amend the Endangered Species Act of 1973; and providing for consideration of the bill (H.R. 5587) to amend the Geothermal Steam Act of 1970.",
        shortText: null,
      }),
    );
    expect(out.headline).toBe(
      "Rule for H.R. 4690, H.Res. 1182, H.R. 1897 + 1 more",
    );
    expect(out.officialTitle).toContain("Providing for consideration");
  });

  it("preserves rule synth even when a CRS summary is also available", () => {
    // Rule resolutions almost never get a useful CRS summary — even
    // when they do, "Rule for H.R. X" beats a procedural restatement
    // of the title. Verify the synth tier wins over summary extract.
    const out = pickBillHeadline(
      input({
        title:
          "Providing for consideration of the bill (H.R. 4690) to amend the Energy Conservation and Production Act, and for other purposes.",
        shortText:
          "This resolution provides for consideration of H.R. 4690 under a closed rule.",
      }),
    );
    expect(out.headline).toBe("Rule for H.R. 4690");
  });

  it("named-act variants take priority even over a procedural title", () => {
    const out = pickBillHeadline(
      input({
        popularTitle: "CHIPS Act",
        title:
          "Providing for the establishment of a semiconductor program, and for other purposes.",
        shortText: "This bill establishes a semiconductor manufacturing fund.",
      }),
    );
    expect(out.headline).toBe("CHIPS Act");
    expect(out.officialTitle).toBeNull();
  });
});

describe("synthesizeRuleHeadline", () => {
  it("returns 'Rule for H.R. X' for a single-bill rule", () => {
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of the bill (H.R. 4690) to amend the Energy Conservation and Production Act, and for other purposes.",
      ),
    ).toBe("Rule for H.R. 4690");
  });

  it("uses 'and' for two bills", () => {
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of the bill (H.R. 100) and the bill (H.R. 200).",
      ),
    ).toBe("Rule for H.R. 100 and H.R. 200");
  });

  it("uses Oxford comma for three bills", () => {
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of bills H.R. 1, H.R. 2, and H.R. 3.",
      ),
    ).toBe("Rule for H.R. 1, H.R. 2, and H.R. 3");
  });

  it("collapses 4+ bills into '+ N more'", () => {
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of bills H.R. 1, H.R. 2, H.R. 3, H.R. 4, and H.R. 5.",
      ),
    ).toBe("Rule for H.R. 1, H.R. 2, H.R. 3 + 2 more");
  });

  it("handles mixed citation types (H.R., H. Res., H.J. Res.)", () => {
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of the bill (H.R. 4690), the resolution (H. Res. 1182), and the joint resolution (H.J. Res. 50).",
      ),
    ).toBe("Rule for H.R. 4690, H.Res. 1182, and H.J.Res. 50");
  });

  it("normalizes whitespace inside the abbreviation", () => {
    // Congress.gov inconsistently emits "H. R." vs "H.R." — both should
    // collapse to the canonical "H.R." form so the headline reads cleanly.
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of the bill (H. R. 4690) and the resolution (H. Res. 1182).",
      ),
    ).toBe("Rule for H.R. 4690 and H.Res. 1182");
  });

  it("dedupes when the same bill is cited twice", () => {
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of the bill (H.R. 4690) to amend the H.R. 4690-related provisions.",
      ),
    ).toBe("Rule for H.R. 4690");
  });

  it("returns null when the title doesn't open with the rule prefix", () => {
    expect(
      synthesizeRuleHeadline(
        "Expressing support for working families and H.R. 4690.",
      ),
    ).toBeNull();
  });

  it("returns null when no bill citations are present", () => {
    expect(
      synthesizeRuleHeadline(
        "Providing for consideration of various legislative matters.",
      ),
    ).toBeNull();
  });
});

describe("synthesizeAmendmentHeadline", () => {
  it("strips the amendment target and trailing boilerplate", () => {
    expect(
      synthesizeAmendmentHeadline(
        "To amend the FISA Amendments Act of 2008 to extend the authorities of title VII of the Foreign Intelligence Surveillance Act of 1978 through April 30, 2026, and for other purposes.",
      ),
    ).toBe(
      "Extend the authorities of title VII of the Foreign Intelligence Surveillance Act of 1978 through April 30, 2026",
    );
  });

  it("handles a non-extension amendment (require, authorize, etc.)", () => {
    expect(
      synthesizeAmendmentHeadline(
        "To amend title 49, United States Code, to require advanced air mobility safety reporting, and for other purposes.",
      ),
    ).toBe("Require advanced air mobility safety reporting");
  });

  it("works without the trailing boilerplate", () => {
    expect(
      synthesizeAmendmentHeadline(
        "To amend the Public Health Service Act to authorize a pandemic preparedness program",
      ),
    ).toBe("Authorize a pandemic preparedness program");
  });

  it("returns null for non-amendment titles", () => {
    expect(
      synthesizeAmendmentHeadline(
        "Expressing the sense of the House regarding fiscal policy.",
      ),
    ).toBeNull();
  });

  it("returns null when the action half is too short", () => {
    expect(
      synthesizeAmendmentHeadline(
        "To amend section 5 of the Tax Code to do X.",
      ),
    ).toBeNull();
  });

  it("returns null when the action begins with another 'amend' (avoids nesting)", () => {
    expect(
      synthesizeAmendmentHeadline(
        "To amend the Code of Federal Regulations to amend the existing rule on widget safety.",
      ),
    ).toBeNull();
  });
});
