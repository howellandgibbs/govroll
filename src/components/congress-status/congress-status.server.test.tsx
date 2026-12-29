/**
 * The pill is in the header of every page, so whatever its server render
 * leaves running, every page view leaves running. A timer keeps the whole
 * render in memory until it fires: with a 24-hour one here, the server ran out
 * of memory several times a day (Dec 2026).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import { makeQueryClient } from "@/lib/query-client";
import { CongressStatus } from "./congress-status";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("leaves no timer running after a server render", () => {
  const html = renderToString(
    <QueryClientProvider client={makeQueryClient()}>
      <CongressStatus />
    </QueryClientProvider>,
  );

  expect(html).toContain("button");
  expect(vi.getTimerCount()).toBe(0);
});
