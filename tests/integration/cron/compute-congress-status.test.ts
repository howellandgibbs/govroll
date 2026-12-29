import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { GET } from "@/app/api/cron/compute-congress-status/route";
import { RECESSES } from "@/lib/congress-session/seed-calendar";
import { realHouseLog, senatePage } from "../../fixtures/floor-pages";
import { getTestPrisma } from "../db";
import { invokeCron } from "../invoke";
import { server } from "../msw-server";

/**
 * The status line's job, from the two floor pages and the seeded calendars to
 * the stored rows, on the evening of Dec 28, 2026: both chambers met for a few
 * minutes that day.
 */

const db = getTestPrisma();

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2026-12-28T18:00:00-05:00"),
  });
  server.use(
    http.get("https://clerk.house.gov/floor/20261228.xml", () =>
      HttpResponse.xml(realHouseLog("20261228")),
    ),
    http.get("https://www.senate.gov/legislative/floor_activity_pail.htm", () =>
      HttpResponse.html(
        senatePage(
          [
            "Thursday, Dec 31, 2026",
            "Convene for a pro forma session at 12:00 p.m.",
          ],
          [
            "Monday, Dec 28, 2026",
            "The Senate convened at 1:00 p.m.  for a pro forma session.",
          ],
        ),
      ),
    ),
  );
});

afterEach(() => vi.useRealTimers());

const run = async () => {
  const res = await invokeCron(GET);
  expect(res.status).toBe(200);
  return res.json();
};

const stored = async () => {
  const rows = await db.congressChamberStatus.findMany({
    orderBy: { chamber: "asc" },
  });
  return rows.map((r) => [
    r.chamber,
    r.status,
    r.detail,
    r.nextTransitionLabel,
    r.source,
  ]);
};

describe("compute-congress-status", () => {
  it("stores what each chamber did today and when the new Congress opens", async () => {
    await run();

    expect(await stored()).toEqual([
      [
        "house",
        "recess",
        "The House met briefly at 10:30 a.m. ET today, with no roll call votes",
        "New Congress convenes Sun, Jan 3",
        "clerk_xml",
      ],
      [
        "senate",
        "recess",
        "The Senate met briefly at 1:00 p.m. ET today, with no roll call votes",
        "New Congress convenes Sun, Jan 3",
        "senate_pail",
      ],
    ]);
  });

  it("falls back on the calendars when neither page answers", async () => {
    server.use(
      http.get("https://clerk.house.gov/floor/*", () =>
        HttpResponse.text("", { status: 403 }),
      ),
      http.get(
        "https://www.senate.gov/legislative/floor_activity_pail.htm",
        () => HttpResponse.text("", { status: 403 }),
      ),
    );
    await run();

    expect(await stored()).toEqual(
      ["house", "senate"].map((chamber) => [
        chamber,
        "recess",
        "Year-End Recess",
        "New Congress convenes Sun, Jan 3",
        "calendar",
      ]),
    );
  });

  it("replaces a seeded break whose dates changed, and leaves other rows alone", async () => {
    const row = (id: string, start: string, end: string, label: string) => ({
      id,
      chamber: "house",
      startDate: new Date(start),
      endDate: new Date(end),
      label,
    });
    await db.congressRecess.createMany({
      data: [
        // As the calendar stood before it ran to the new Congress.
        row(
          "house:2026-12-18:2026-12-31",
          "2026-12-18",
          "2026-12-31",
          "Year-End Recess",
        ),
        row("added-by-hand", "2026-03-02", "2026-03-02", "Snow day"),
      ],
    });

    expect((await run()).seeded).toEqual({
      written: RECESSES.length,
      removed: 1,
    });
    const ids = (await db.congressRecess.findMany()).map((r) => r.id);
    expect(ids).toHaveLength(RECESSES.length + 1);
    expect(ids).toContain("added-by-hand");
    expect(ids).toContain("house:2026-12-18:2027-01-02");
    expect(ids).not.toContain("house:2026-12-18:2026-12-31");

    // From then on there is nothing to write.
    expect((await run()).seeded).toEqual({ written: 0, removed: 0 });
  });
});
