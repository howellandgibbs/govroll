import { describe, expect, it } from "vitest";
import { findChangedBills } from "@/lib/stale-bill-content";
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

/** A bill that passed on Dec 4 and was last read in September. */
const seedPassed = (overrides: Parameters<typeof seedBill>[0] = {}) =>
  seedBill({
    currentStatus: "passed_bill",
    latestActionDate: at("2026-12-04"),
    ...read("2026-09-10T15:54:38Z"),
    ...overrides,
  });

const dueIds = async (limit = 10) =>
  (await findChangedBills(getTestPrisma(), limit, NOW)).map((b) => b.id);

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

  it("follows an ended Congress's bills only while they're still moving", async () => {
    const ended = { congressNumber: 118 };
    const signedLate = await seedPassed(ended);
    await seedPassed({
      ...ended,
      latestActionDate: at("2025-01-04"),
      ...read("2024-06-01T00:00:00Z"),
      congressUpdatedAt: at("2026-12-10"),
    });
    expect(await dueIds()).toEqual([signedLate.id]);
  });
});
