// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { SponsorCard } from "./sponsor-card";

afterEach(cleanup);

/** The line under the sponsor, for a bill whose cosponsors we don't list. */
function cosponsorLine(cosponsorCount: number, split: string | null) {
  render(
    <SponsorCard
      sponsor="Sen. Grassley, Chuck [R-IA]"
      rep={null}
      cosponsors={[]}
      cosponsorCount={cosponsorCount}
      cosponsorPartySplit={split}
    />,
  );
  return screen.getByText(/cosponsor/).textContent;
}

describe("SponsorCard", () => {
  it("gives the cosponsors' number alone until their parties are known", () => {
    expect(cosponsorLine(84, null)).toBe("84 cosponsors");
  });

  it("adds their parties once they are", () => {
    expect(cosponsorLine(3, "2 D, 1 R")).toBe(
      "3 cosponsors — mostly Democrats",
    );
  });
});
