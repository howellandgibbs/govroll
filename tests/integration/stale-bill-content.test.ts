import { describe, expect, it } from "vitest";
import {
  findChangedBills,
  markWholeTexts,
  startReadingRules,
} from "@/lib/stale-bill-content";
import { getTestPrisma } from "./db";
import { seedBill } from "./fixtures";

const NOW = new Date("2026-12-11T14:00:00Z");
const at = (iso: string) => new Date(iso);

/** Stamps of a read that got everything, and of one that didn't. */
const read = (iso: string) => ({
  textFetchAttemptedAt: at(iso),
  contentReadAt: at(iso),
});
const tried = (iso: string) => ({ textFetchAttemptedAt: at(iso) });

const NAMES: Record<string, string> = {
  ih: "Introduced in House",
  is: "Introduced in Senate",
  rh: "Reported in House",
  pcs: "Placed on Calendar Senate",
  eh: "Engrossed in House",
  es: "Engrossed in Senate",
  enr: "Enrolled Bill",
};

/** A text we hold, stored since the parser was repaired unless told otherwise. */
const seedText = (
  billId: number,
  versionCode: string,
  versionDate: string,
  createdAt = "2026-04-20",
  fullText = "Section 1. Short title",
) =>
  getTestPrisma().billTextVersion.create({
    data: {
      billId,
      versionCode,
      versionType: NAMES[versionCode],
      versionDate: at(versionDate),
      createdAt: at(createdAt),
      fullText,
    },
  });

/** A bill that passed on Dec 4 and was last read in September. */
const seedPassed = (overrides: Parameters<typeof seedBill>[0] = {}) =>
  seedBill({
    currentStatus: "passed_bill",
    latestActionDate: at("2026-12-04"),
    ...read("2026-09-10T15:54:38Z"),
    ...overrides,
  });

const dueIds = async (limit = 10, now = NOW) =>
  (await findChangedBills(getTestPrisma(), limit, now)).map((b) => b.id);

describe("findChangedBills", () => {
  it("finds a bill that acted since we read it, even with nothing missing", async () => {
    // Everything the refresh jobs used to look for, all present, all of it
    // about the bill Congress replaced.
    const bill = await seedPassed({
      sponsor: "Rep. X [D-CA-1]",
      sponsorBioguideId: "X000001",
      shortText: "This bill modifies retirement accounts.",
      fullText: "The introduced text.",
      lastMetadataRefreshAt: at("2026-12-10"),
    });
    expect(await dueIds()).toEqual([bill.id]);
  });

  it("finds a bill we've never read", async () => {
    const bill = await seedBill({
      currentStatus: "reported",
      latestActionDate: at("2026-03-01"),
    });
    expect(await dueIds()).toEqual([bill.id]);
  });

  it("leaves a bill alone once it's been read and has settled", async () => {
    await seedPassed(read("2026-12-07T10:00:00Z"));
    expect(await dueIds()).toEqual([]);
  });

  it("leaves introduced bills alone", async () => {
    await seedPassed({ currentStatus: "introduced" });
    expect(await dueIds()).toEqual([]);
  });

  it("finds a bill a committee has reported, though its status says introduced", async () => {
    const reported = await seedPassed({ currentStatus: "introduced" });
    await getTestPrisma().billAction.create({
      data: {
        billId: reported.id,
        actionDate: at("2026-12-04"),
        actionType: "Calendars",
        text: "Placed on the Union Calendar, Calendar No. 612.",
      },
    });
    expect(await dueIds()).toEqual([reported.id]);
  });

  it("finds a bill Congress.gov revised without any new action", async () => {
    const revised = await seedPassed({
      ...read("2026-12-07T10:00:00Z"),
      congressUpdatedAt: at("2026-12-09"),
    });
    await seedPassed({
      ...read("2026-12-07T10:00:00Z"),
      congressUpdatedAt: at("2026-12-05"),
    });
    expect(await dueIds()).toEqual([revised.id]);
  });

  it("reads a bill again once the day of its update is over", async () => {
    // Congress.gov gives the day, not the time. The summary of H.R. 7432 as the
    // Senate passed it came out at 21:01 UTC on Dec 17; a read that morning
    // would have missed it.
    const bill = await seedPassed({
      latestActionDate: at("2026-12-15"),
      congressUpdatedAt: at("2026-12-17"),
      ...read("2026-12-17T10:00:00Z"),
    });
    expect(await dueIds(10, at("2026-12-18T08:00:00Z"))).toEqual([]);
    expect(await dueIds(10, at("2026-12-18T12:00:00Z"))).toEqual([bill.id]);

    await getTestPrisma().bill.update({
      where: { id: bill.id },
      data: read("2026-12-18T12:00:00Z"),
    });
    expect(await dueIds(10, at("2026-12-20T12:00:00Z"))).toEqual([]);
  });

  it("re-reads a bill that just acted daily, since its text and title come later", async () => {
    const acted = { latestActionDate: at("2026-12-10") };
    const yesterday = await seedPassed({
      ...acted,
      ...read("2026-12-10T08:00:00Z"),
    });
    await seedPassed({ ...acted, ...read("2026-12-10T20:00:00Z") });
    expect(await dueIds()).toEqual([yesterday.id]);
  });

  it("retries a failed read every few hours, not every run", async () => {
    const thisMorning = await seedPassed(tried("2026-12-11T07:00:00Z"));
    await seedPassed(tried("2026-12-11T12:00:00Z"));
    // Never read at all, as every bill was when contentReadAt was added.
    const never = await seedBill({
      currentStatus: "reported",
      latestActionDate: at("2026-03-01"),
      ...tried("2026-04-01T00:00:00Z"),
    });
    expect(await dueIds()).toEqual([thisMorning.id, never.id]);
  });

  it("takes the latest action first", async () => {
    // A cosponsor joined the older bill today; the newer one just passed.
    const cosponsored = await seedPassed({
      latestActionDate: at("2026-10-01"),
      congressUpdatedAt: at("2026-12-11"),
    });
    const passed = await seedPassed({
      latestActionDate: at("2026-12-10"),
      congressUpdatedAt: at("2026-12-10"),
    });
    expect(await dueIds()).toEqual([passed.id, cosponsored.id]);
    expect(await dueIds(1)).toEqual([passed.id]);
    expect(await dueIds(0)).toEqual([]);
  });

  describe("laws whose signed text we don't have", () => {
    /** S. 2, a law since June, with only the Senate calendar's text of it. */
    const seedLaw = (overrides: Parameters<typeof seedBill>[0] = {}) =>
      seedPassed({
        currentStatus: "enacted_signed",
        currentStatusDate: at("2026-06-10"),
        latestActionDate: at("2026-06-10"),
        ...overrides,
      });

    it("come before a bill that has just passed", async () => {
      const law = await seedLaw();
      await seedText(law.id, "pcs", "2026-05-20T04:00:00Z");
      const passed = await seedPassed();
      expect(await dueIds()).toEqual([law.id, passed.id]);
    });

    it("stay due until we have it", async () => {
      const law = await seedLaw(read("2026-12-30T01:00:00Z"));
      await seedText(law.id, "es", "2026-05-20T04:00:00Z");
      // Asked for every few hours, not on every run.
      expect(await dueIds(10, at("2026-12-30T06:00:00Z"))).toEqual([]);
      expect(await dueIds(10, at("2026-12-30T08:00:00Z"))).toEqual([law.id]);

      await seedText(law.id, "enr", "2026-06-05T12:00:00Z");
      expect(await dueIds(10, at("2026-12-30T08:00:00Z"))).toEqual([]);
    });
  });

  it("reads every law once more, since its summary may be an older version's", async () => {
    // S. 1582, the GENIUS Act, signed in July 2025. The summary of the law came
    // out after we last read it, so the page kept the introduced bill's.
    const settled = {
      latestActionDate: at("2025-07-18"),
      ...read("2026-04-20T06:00:00Z"),
    };
    const law = await seedPassed({
      ...settled,
      currentStatus: "enacted_signed",
    });
    await seedText(law.id, "enr", "2025-07-18T12:00:00Z");
    const passed = await seedPassed(settled);
    await seedText(passed.id, "es", "2025-07-18T04:00:00Z");
    await startReadingRules(getTestPrisma(), NOW);
    expect(await dueIds()).toEqual([law.id]);

    await getTestPrisma().bill.update({
      where: { id: law.id },
      data: read("2026-12-11T16:00:00Z"),
    });
    // A later run doesn't start the rules again.
    await startReadingRules(getTestPrisma(), at("2026-12-31T12:00:00Z"));
    expect(await dueIds(10, at("2026-12-31T12:00:00Z"))).toEqual([]);
  });

  it("reads a bill once more to name a text copied from GovInfo", async () => {
    // H.R. 4016, whose page called its text "pcs, Apr 20, 2026".
    const settled = {
      latestActionDate: at("2025-07-31"),
      ...read("2026-04-20T06:00:00Z"),
    };
    const copied = await seedPassed(settled);
    const text = await seedText(copied.id, "pcs", "2026-04-20T06:00:00Z");
    await getTestPrisma().billTextVersion.update({
      where: { id: text.id },
      data: { versionType: "pcs" },
    });
    await seedText((await seedPassed(settled)).id, "pcs", "2025-07-31");
    await startReadingRules(getTestPrisma(), NOW);
    expect(await dueIds()).toEqual([copied.id]);

    // Once, whether or not Congress.gov had a name for it.
    await getTestPrisma().bill.update({
      where: { id: copied.id },
      data: read("2026-12-11T16:00:00Z"),
    });
    expect(await dueIds(10, at("2026-12-31T12:00:00Z"))).toEqual([]);
  });

  it("puts a bill that passed since our newest text ahead of a later action", async () => {
    // Both changed. We hold the text the first was reported with, before the
    // House passed it, and the text the second passed with.
    const outOfDate = await seedPassed({
      currentStatus: "pass_over_house",
      currentStatusDate: at("2026-05-12"),
      latestActionDate: at("2026-05-13"),
      ...read("2026-04-20T06:00:00Z"),
    });
    await seedText(outOfDate.id, "rh", "2026-03-02T05:00:00Z");
    const current = await seedPassed({
      currentStatus: "pass_over_house",
      currentStatusDate: at("2026-12-01"),
    });
    await seedText(current.id, "eh", "2026-12-01T05:00:00Z");
    expect(await dueIds()).toEqual([outOfDate.id, current.id]);
  });

  it("puts a bill that has acted since we tried it ahead of the old parser's texts", async () => {
    // ingest-health sends an alert when a bill's new status is 72 hours old and
    // we haven't read it since. Checking the old texts takes longer than that.
    const settled = read("2026-12-09T08:00:00Z");
    const law = await seedPassed({
      ...settled,
      currentStatus: "enacted_signed",
      latestActionDate: at("2026-06-10"),
    });
    await seedText(law.id, "enr", "2026-06-05T12:00:00Z", "2026-04-10");
    const passed = await seedPassed({
      ...settled,
      currentStatusDate: at("2026-06-01"),
      latestActionDate: at("2026-06-02"),
    });
    await seedText(passed.id, "eh", "2026-06-01T04:00:00Z", "2026-04-10");
    const reported = await seedPassed({
      ...settled,
      currentStatus: "reported",
      currentStatusDate: at("2026-12-10"),
      latestActionDate: at("2026-12-10"),
    });
    await seedText(reported.id, "ih", "2026-01-15");
    // Nothing but a cosponsor since.
    const cosponsored = await seedPassed({
      ...settled,
      congressUpdatedAt: at("2026-12-10"),
    });
    await seedText(cosponsored.id, "eh", "2026-12-04T05:00:00Z");
    expect(await dueIds()).toEqual([
      reported.id,
      law.id,
      passed.id,
      cosponsored.id,
    ]);
  });

  it("finds a bill with a text from the old parser, until it's been checked", async () => {
    // An introduced bill's too: a text that stops at "is amended to read as
    // follows:" is wrong wherever the bill stands.
    const settled = {
      latestActionDate: at("2026-02-01"),
      ...read("2026-12-11T01:00:00Z"),
    };
    const bill = await seedPassed({ ...settled, currentStatus: "introduced" });
    const text = await seedText(bill.id, "ih", "2026-01-15", "2026-04-10");
    const reread = await seedPassed(settled);
    await seedText(reread.id, "eh", "2026-01-31", "2026-04-20");
    expect(await dueIds()).toEqual([bill.id]);

    await getTestPrisma().billTextVersion.update({
      where: { id: text.id },
      data: { createdAt: NOW },
    });
    expect(await dueIds()).toEqual([]);
  });

  it("doesn't check an old text that can't lack anything", async () => {
    const seedOld = async (fullText: string) => {
      const bill = await seedPassed({
        currentStatus: "introduced",
        latestActionDate: at("2026-02-01"),
      });
      await seedText(bill.id, "is", "2026-01-15", "2026-04-10", fullText);
      return bill.id;
    };
    // How S. 254 ended, without the exemption it writes.
    const cut = await seedOld(
      "Section 101(b) of the Marine Mammal Protection Act Of 1972 (16 U.S.C. 1371(b)) is amended to read as follows:",
    );
    // These two were read again when the parser was repaired, or never parsed.
    await seedOld("Section 212 is amended by adding at the end The following:");
    await seedOld("<html><body><pre>[Congressional Bills 119th Congress]");
    expect(await dueIds()).toHaveLength(3);

    await markWholeTexts(getTestPrisma(), NOW);
    expect(await dueIds()).toEqual([cut]);
  });

  it("gives every fifth place to the bill that has waited longest", async () => {
    // December 2026: more bills act each day than a batch holds.
    const acting = [];
    for (let day = 11; day > 4; day--) {
      acting.push(
        await seedPassed({
          latestActionDate: at(`2026-12-${String(day).padStart(2, "0")}`),
        }),
      );
    }
    const july = await seedPassed({
      currentStatus: "reported",
      latestActionDate: at("2026-07-14"),
      ...tried("2026-04-20T06:00:00Z"),
    });
    const june = await seedPassed({
      currentStatus: "reported",
      latestActionDate: at("2026-06-02"),
      ...tried("2026-04-19T06:00:00Z"),
    });
    const [a, b, c, d, e, f, g] = acting.map((bill) => bill.id);
    expect(await dueIds(5)).toEqual([a, b, c, d, june.id]);
    expect(await dueIds()).toEqual([a, b, c, d, june.id, e, f, g, july.id]);
    expect(await dueIds(1)).toEqual([a]);
  });

  it("follows an ended Congress's bills for 90 days", async () => {
    // The 119th ends at noon Eastern on Jan 3 2027.
    await seedPassed({ congressNumber: 118 });
    const passed = await seedPassed();
    expect(await dueIds()).toEqual([passed.id]);
    expect(await dueIds(10, at("2027-01-04T00:00:00Z"))).toEqual([passed.id]);
    expect(await dueIds(10, at("2027-04-03T16:59:00Z"))).toEqual([passed.id]);
    expect(await dueIds(10, at("2027-04-03T17:00:00Z"))).toEqual([]);
  });
});
