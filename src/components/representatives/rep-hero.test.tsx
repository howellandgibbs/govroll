// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { RepresentativeInfo } from "@/types";
import { RepHero } from "./rep-hero";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-28T17:00:00Z") });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const cornyn: RepresentativeInfo = {
  id: 1,
  bioguideId: "C001056",
  slug: "john-cornyn",
  firstName: "John",
  lastName: "Cornyn",
  state: "TX",
  district: null,
  party: "Republican",
  chamber: "senator",
  imageUrl: null,
  link: null,
  phone: "202-224-2934",
  termEnd: new Date("2027-01-03"),
};

describe("RepHero", () => {
  it("names a member as they're known, not by the legal first name", () => {
    render(
      <RepHero
        rep={{
          ...cornyn,
          firstName: "Joshua",
          lastName: "Hawley",
          nickname: "Josh",
          officialName: "Josh Hawley",
        }}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Josh Hawley" }),
    ).toBeInTheDocument();
    expect(screen.getByAltText("Josh Hawley")).toBeInTheDocument();
  });

  it("gives a sitting member's seat, term and phone number", () => {
    render(<RepHero rep={cornyn} />);
    expect(screen.getByText("U.S. Senator, TX")).toBeInTheDocument();
    expect(
      screen.getByText("Current term ends January 3, 2027"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "202-224-2934" })).toHaveAttribute(
      "href",
      "tel:202-224-2934",
    );
  });

  it("says somebody has left, and offers no way to call them", () => {
    render(
      <RepHero
        rep={{
          ...cornyn,
          bioguideId: "G000359",
          firstName: "Lindsey",
          lastName: "Graham",
          state: "SC",
          chamber: "former_senator",
          phone: "202-224-5972",
          termEnd: new Date("2026-07-11"),
        }}
      />,
    );
    expect(
      screen.getByText("Former U.S. Senator for South Carolina"),
    ).toBeInTheDocument();
    expect(screen.getByText("Served until July 11, 2026")).toBeInTheDocument();
    expect(screen.queryByText(/next election|current term/i)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("leaves out a departure date we don't have", () => {
    render(
      <RepHero
        rep={{
          ...cornyn,
          chamber: "former_representative",
          district: "20",
          state: "FL",
          termEnd: null,
        }}
      />,
    );
    expect(
      screen.getByText(
        "Former U.S. Representative for the 20th district of Florida",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/served|term|election/i)).toBeNull();
  });
});
