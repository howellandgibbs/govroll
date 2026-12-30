// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RepresentativesDashboard } from "./representatives-dashboard";

const padilla = {
  bioguideId: "P000145",
  slug: "alejandro-padilla",
  name: "Alex Padilla",
  firstName: "Alejandro",
  lastName: "Padilla",
  party: "Democrat",
  chamber: "senator",
  state: "CA",
  district: null,
  phone: null,
  termEnd: "2029-01-03T00:00:00.000Z",
};
const schiff = {
  ...padilla,
  bioguideId: "S001150",
  slug: "adam-schiff",
  name: "Adam B. Schiff",
  firstName: "Adam",
  lastName: "Schiff",
  termEnd: "2031-01-03T00:00:00.000Z",
};
const sherman = {
  ...padilla,
  bioguideId: "S000344",
  slug: "brad-sherman",
  name: "Brad Sherman",
  firstName: "Brad",
  lastName: "Sherman",
  chamber: "representative",
  district: "32",
  termEnd: "2027-01-03T00:00:00.000Z",
};

/** Show the dashboard to somebody whose saved address gets this answer. */
function showFor(answer: object) {
  localStorage.setItem("govroll_address", "200 N Spring St, Los Angeles, CA");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(answer)),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RepresentativesDashboard />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  // React Query and findBy need the real timers.
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2026-12-28T17:00:00Z"),
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("RepresentativesDashboard", () => {
  it("says where a typed address goes", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RepresentativesDashboard />
      </QueryClientProvider>,
    );
    expect(
      screen.getByText(/It goes to our server and to the services/),
    ).toHaveTextContent(
      "We use your address only to find your district. It goes to our server and to the services that look up addresses, and we don't save it in our database.",
    );
    expect(screen.queryByText(/stays on your device/)).toBeNull();
  });

  it("shows three members, each with what we know of their term", async () => {
    showFor({
      representatives: [padilla, schiff, sherman],
      state: "CA",
      district: "32",
    });
    expect(await screen.findByText("Brad Sherman")).toBeInTheDocument();
    expect(screen.getByText("U.S. Representative · CA-32")).toBeInTheDocument();
    expect(
      screen.getByText("Current term ends January 3, 2027"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Next election in November 2028"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Next election in November 2030"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Vacant seat")).toBeNull();
  });

  it("says a seat is vacant instead of leaving it out", async () => {
    // CA-34 has had no member since Jimmy Gomez resigned on Dec 3 2026.
    showFor({
      representatives: [padilla, schiff],
      state: "CA",
      district: "34",
    });
    expect(await screen.findByText("Vacant seat")).toBeInTheDocument();
    expect(screen.getByText("U.S. Representative · CA-34")).toBeInTheDocument();
  });

  it("claims no vacancy when the answer doesn't say where the address is", async () => {
    showFor({ representatives: [padilla] });
    expect(await screen.findByText("Alex Padilla")).toBeInTheDocument();
    expect(screen.queryByText("Vacant seat")).toBeNull();
  });
});
