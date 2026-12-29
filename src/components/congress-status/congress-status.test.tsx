// @vitest-environment jsdom
/**
 * What the header pill and its popover print, from a status and a calendar
 * that are already in the cache. No network.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChamberStatusPayload } from "@/app/api/congress/status/route";
import type { Chamber } from "@/lib/congress-session/types";
import { RECESSES } from "@/lib/congress-session/seed-calendar";
import { CongressStatus } from "./congress-status";
import { CONGRESS_STATUS_QUERY_KEY } from "./status-query";

const MLK_WEEK =
  "Next recess Jan 15 — Martin Luther King Jr. Day District Work Period";

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2027-01-03T17:30:00Z"),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function payload(
  chamber: Chamber,
  overrides: Partial<ChamberStatusPayload>,
): ChamberStatusPayload {
  return {
    chamber,
    status: "in_session",
    detail: "Convened at 12:00 p.m. ET",
    source: "calendar",
    lastActionAt: null,
    nextTransitionAt: null,
    nextTransitionLabel: null,
    scheduledConveneAt: null,
    lastCheckedAt: new Date().toISOString(),
    ...overrides,
  };
}

function renderPill() {
  const client = new QueryClient();
  client.setQueryData(CONGRESS_STATUS_QUERY_KEY, {
    chambers: {
      house: payload("house", {
        nextTransitionAt: "2027-01-15T00:00:00.000Z",
        nextTransitionLabel: MLK_WEEK,
      }),
      senate: payload("senate", {}),
    },
  });
  const rows = (chamber: Chamber) =>
    RECESSES.filter((r) => r.chamber === chamber);
  client.setQueryData(["congress-calendar"], {
    recesses: { house: rows("house"), senate: rows("senate") },
  });
  render(
    <QueryClientProvider client={client}>
      <CongressStatus />
    </QueryClientProvider>,
  );
}

it("leaves the recess's name to the popover, where there's room for it", () => {
  renderPill();
  const pill = screen.getByRole("status");
  expect(pill).toHaveTextContent("In Session· House· Next recess Jan 15");
  expect(pill).not.toHaveTextContent("Martin Luther King");

  fireEvent.click(screen.getByRole("button"));

  expect(screen.getByText(MLK_WEEK)).toBeInTheDocument();
});

it("shows the opening Sunday as a day in session, and other Sundays as a weekend", () => {
  renderPill();
  fireEvent.click(screen.getByRole("button"));

  expect(
    screen.getByTitle("Sun, Jan 3 · House in session · Senate in session"),
  ).toBeInTheDocument();
  expect(screen.getByTitle("Sun, Jan 10 · Weekend")).toBeInTheDocument();
  expect(
    screen.getByTitle("Fri, Jan 8 · House out · Senate in session"),
  ).toBeInTheDocument();
});
