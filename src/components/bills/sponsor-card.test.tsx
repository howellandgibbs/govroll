// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { SponsorCard } from "./sponsor-card";

afterEach(cleanup);

/** The card of a bill whose sponsor has no page and whose cosponsors we don't
 *  list, apart from `props`. */
const renderCard = (props: Partial<ComponentProps<typeof SponsorCard>>) =>
  render(
    <SponsorCard
      sponsor="Sen. Grassley, Chuck [R-IA]"
      rep={null}
      cosponsors={[]}
      cosponsorCount={0}
      cosponsorPartySplit={null}
      {...props}
    />,
  );

/** The line under the sponsor. */
function cosponsorLine(count: number, split: string | null) {
  renderCard({ cosponsorCount: count, cosponsorPartySplit: split });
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

  it("keeps Congress.gov's name for a sponsor until we know what they go by", () => {
    renderCard({
      sponsor: "Rep. Barr, Andy [R-KY-6]",
      rep: {
        bioguideId: "B001282",
        slug: "garland-barr",
        firstName: "Garland",
        lastName: "Barr",
        nickname: null,
        officialName: null,
      },
    });
    expect(screen.getByRole("link").textContent).toContain("Andy Barr");
  });

  it("shows the resident commissioner, as Congress.gov writes the title", () => {
    renderCard({ sponsor: "Rescom. Hernández, Pablo Jose [D-PR-At Large]" });
    expect(screen.getByText("Pablo Hernández")).toBeTruthy();
    expect(
      screen.getByText("Resident Commissioner · PR-At Large"),
    ).toBeTruthy();
  });
});
