import { afterEach, describe, expect, it, vi } from "vitest";
import { houseLog, realHouseLog } from "../../../tests/fixtures/floor-pages";
import { getHouseFloorReport, readHouseLog } from "./clerk-xml";

const et = (time: string) => new Date(`${time}:00-05:00`);

describe("readHouseLog", () => {
  it("reads a short meeting and the next one from the Clerk's own times", async () => {
    // Dec 28, 2026: gavel at 10:30, gone at 10:33, "The next meeting is
    // scheduled for 3:00 p.m. on December 31, 2026."
    const report = await readHouseLog(
      realHouseLog("20261228"),
      et("2026-12-28T11:30"),
    );

    expect(report).toEqual({
      source: "clerk_xml",
      latest: {
        convenedAt: et("2026-12-28T10:30"),
        adjournedAt: et("2026-12-28T10:33"),
        proForma: true,
        sineDie: false,
      },
      next: { at: et("2026-12-31T15:00"), proForma: null },
    });
  });

  it("doesn't take a pause during the day for an adjournment", async () => {
    // Dec 21, 2026: "do now recess" at 1:58, back at 4:00.
    const report = await readHouseLog(
      realHouseLog("20261221", "20261221T14:10"),
      et("2026-12-21T14:10"),
    );

    expect(report?.latest).toEqual({
      convenedAt: et("2026-12-21T09:00"),
      adjournedAt: null,
      proForma: null,
      sineDie: false,
    });
  });

  it("knows a day's work from a pro forma session once it's over", async () => {
    const report = await readHouseLog(
      realHouseLog("20261221"),
      et("2026-12-21T17:30"),
    );

    expect(report?.latest).toMatchObject({
      adjournedAt: et("2026-12-21T17:02"),
      proForma: false,
    });
    expect(report?.next?.at).toEqual(et("2026-12-24T11:00"));
  });

  it("finds both meetings on the day one Congress ends and the next begins", async () => {
    const at = (time: string) =>
      readHouseLog(
        realHouseLog("20250103", `20250103T${time}`),
        et(`2025-01-03T${time}`),
      );

    expect((await at("11:58"))?.latest).toMatchObject({
      convenedAt: et("2025-01-03T11:00"),
      adjournedAt: et("2025-01-03T11:57"),
      sineDie: true,
    });
    expect((await at("12:10"))?.latest).toMatchObject({
      convenedAt: et("2025-01-03T12:00"),
      adjournedAt: null,
      sineDie: false,
    });
    expect((await at("18:30"))?.latest).toMatchObject({
      convenedAt: et("2025-01-03T12:00"),
      adjournedAt: et("2025-01-03T18:26"),
      sineDie: false,
    });
  });

  it("counts a meeting as begun while its file is on the way, but not for long", async () => {
    const log = realHouseLog("20261228"); // next: Dec 31 at 3:00 p.m.

    expect(await readHouseLog(log, et("2026-12-31T15:10"))).toMatchObject({
      latest: { convenedAt: et("2026-12-31T15:00"), adjournedAt: null },
      next: null,
    });
    expect(await readHouseLog(log, et("2026-12-31T15:30"))).toBeNull();
  });

  it("gives up on a log that stopped in the middle of a day", async () => {
    const log = realHouseLog("20261221", "20261221T16:45");

    expect(await readHouseLog(log, et("2026-12-22T02:00"))).not.toBeNull();
    expect(await readHouseLog(log, et("2026-12-22T06:00"))).toBeNull();
  });

  it("answers nothing for a file with no meeting in it", async () => {
    const now = et("2026-12-28T11:30");
    expect(await readHouseLog("<html><body/></html>", now)).toBeNull();
    expect(await readHouseLog(houseLog(null), now)).toBeNull();
  });
});

describe("getHouseFloorReport", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Serves the given days' files and answers the rest with `otherwise`. */
  function serve(files: Record<string, string>, otherwise = 404) {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const day = url.match(/floor\/(\d+)\.xml$/)![1];
      asked.push(day);
      return files[day]
        ? new Response(files[day])
        : new Response("", { status: otherwise });
    });
    return asked;
  }

  it("goes back to the last day the House met", async () => {
    const asked = serve({ "20261228": realHouseLog("20261228") });

    const report = await getHouseFloorReport(et("2026-12-30T09:00"));

    expect(asked).toEqual(["20261230", "20261229", "20261228"]);
    expect(report?.next?.at).toEqual(et("2026-12-31T15:00"));
  });

  it("answers nothing when the Clerk refuses, not an older day's log", async () => {
    const asked = serve({ "20261228": realHouseLog("20261228") }, 403);

    expect(await getHouseFloorReport(et("2026-12-30T09:00"))).toBeNull();
    expect(asked).toEqual(["20261230"]);
  });

  it("answers nothing when the file isn't XML or the request fails", async () => {
    serve({ "20261228": "<html><p>Service unavailable" });
    expect(await getHouseFloorReport(et("2026-12-28T11:30"))).toBeNull();

    vi.stubGlobal("fetch", async () => {
      throw new Error("timed out");
    });
    expect(await getHouseFloorReport(et("2026-12-28T11:30"))).toBeNull();
  });
});
