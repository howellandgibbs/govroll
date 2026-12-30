import { describe, expect, it } from "vitest";
import { dateUndatedTexts } from "@/lib/text-version-dates";
import { getTestPrisma } from "./db";
import { seedBill } from "./fixtures";

const at = (iso: string) => new Date(iso);

const seedText = (
  billId: number,
  versionCode: string,
  versionType: string,
  versionDate: string,
) =>
  getTestPrisma().billTextVersion.create({
    data: { billId, versionCode, versionType, versionDate: at(versionDate) },
  });

/** Each stored text's name and date, oldest first, after dating them. */
async function dated() {
  await dateUndatedTexts(getTestPrisma());
  const rows = await getTestPrisma().billTextVersion.findMany({
    orderBy: { versionDate: "asc" },
  });
  return rows.map((v) => [v.versionType, v.versionDate.toISOString()]);
}

describe("dateUndatedTexts", () => {
  it("dates an enrolled bill the day it went to the President", async () => {
    // H.R. 1, signed Jul 4 2025, which read "Enrolled Bill · Apr 17, 2026".
    const bill = await seedBill({
      billId: "house_bill-1-119",
      currentStatus: "enacted_signed",
      latestActionDate: at("2025-07-04"),
    });
    await getTestPrisma().billAction.createMany({
      data: [
        ["2025-07-03", "Passed/agreed to in House."],
        ["2025-07-03", "Presented to President."],
        ["2025-07-04", "Signed by President."],
      ].map(([day, text]) => ({ billId: bill.id, actionDate: at(day), text })),
    });
    await seedText(
      bill.id,
      "eas",
      "Engrossed Amendment Senate",
      "2025-07-01T04:00:00Z",
    );
    await seedText(bill.id, "enr", "Enrolled Bill", "2026-04-17T14:05:09Z");

    const expected = [
      ["Engrossed Amendment Senate", "2025-07-01T04:00:00.000Z"],
      ["Enrolled Bill", "2025-07-03T12:00:00.000Z"],
    ];
    expect(await dated()).toEqual(expected);
    expect(await dated()).toEqual(expected);
  });

  it("goes by the latest action until then, still after the text of that day", async () => {
    const bill = await seedBill({
      currentStatus: "passed_bill",
      latestActionDate: at("2026-12-22"),
    });
    await seedText(bill.id, "enr", "Enrolled Bill", "2026-12-24T03:10:00Z");
    await seedText(
      bill.id,
      "eas",
      "Engrossed Amendment Senate",
      "2026-12-22T05:00:00Z",
    );
    expect(await dated()).toEqual([
      ["Engrossed Amendment Senate", "2026-12-22T05:00:00.000Z"],
      ["Enrolled Bill", "2026-12-22T12:00:00.000Z"],
    ]);

    await getTestPrisma().billAction.create({
      data: {
        billId: bill.id,
        actionDate: at("2026-12-28"),
        text: "Presented to President.",
      },
    });
    expect((await dated())[1]).toEqual([
      "Enrolled Bill",
      "2026-12-28T12:00:00.000Z",
    ]);
  });

  it("names and dates GovInfo's copy of an introduced text as Congress.gov does", async () => {
    // H.R. 685 read "ih · Apr 20, 2026". Congress.gov: "Introduced in House",
    // 2025-01-23T05:00:00Z, and an hour less in summer.
    const winter = await seedBill({ introducedDate: at("2025-01-23") });
    await seedText(winter.id, "ih", "ih", "2026-04-20T05:44:01Z");
    const summer = await seedBill({ introducedDate: at("2025-07-10") });
    await seedText(summer.id, "is", "is", "2026-04-20T06:12:55Z");
    expect(await dated()).toEqual([
      ["Introduced in House", "2025-01-23T05:00:00.000Z"],
      ["Introduced in Senate", "2025-07-10T04:00:00.000Z"],
    ]);
  });

  it("leaves Congress.gov's own names and dates alone", async () => {
    const bill = await seedBill({
      introducedDate: at("2025-01-16"),
      latestActionDate: at("2026-05-01"),
    });
    // S. 145's introduced text carries a later date, officially.
    const official = [
      ["is", "Introduced in Senate", "2025-02-20T05:00:00.000Z"],
      ["rs", "Reported to Senate", "2026-04-29T04:00:00.000Z"],
      ["eh", "eh", "2026-05-02T04:00:00.000Z"],
    ];
    for (const [code, type, date] of official) {
      await seedText(bill.id, code, type, date);
    }
    expect(await dated()).toEqual(
      official.map(([, type, date]) => [type, date]),
    );
  });
});
