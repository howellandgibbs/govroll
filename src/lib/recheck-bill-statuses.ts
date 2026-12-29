import type { PrismaClient } from "@/generated/prisma/client";
import { getCongressStartDate, getCurrentCongress } from "./momentum";
import { checkStoredStatus } from "./reconcile-bill-status";

/**
 * Names the rules that turn an action log into a status (bill-events and
 * reconcile-bill-status). Change it when they change, and every stored status
 * is worked out again from the actions we already have.
 *
 * backfill-bill-actions corrects a status too, but only when it next reads
 * that bill from Congress.gov. It has no reason to read a bill whose log is up
 * to date, so a status an old rule got wrong would stay wrong.
 */
export const STATUS_RULES = "status-rules-2026-12";

const CHUNK = 250;

export interface RecheckResult {
  checked: number;
  corrected: number;
  /** Every Congress has been checked against the current rules. */
  finished: boolean;
}

/**
 * Work out stored statuses again under the current rules, a Congress at a
 * time from the newest. The IngestCursor row holds the start of the last one
 * finished, so a run that hits its deadline is picked up by the next, and once
 * all are done a run costs two small queries.
 */
export async function recheckStatuses(
  db: PrismaClient,
  deadline: number,
): Promise<RecheckResult> {
  const mark = await db.ingestCursor.findUnique({
    where: { key: STATUS_RULES },
  });
  let last = mark ? getCurrentCongress(mark.cursor) : null;
  let checked = 0;
  let corrected = 0;

  for (;;) {
    const { _max } = await db.bill.aggregate({
      _max: { congressNumber: true },
      where: last === null ? {} : { congressNumber: { lt: last } },
    });
    const congress = _max.congressNumber;
    if (congress === null) return { checked, corrected, finished: true };

    let afterId = 0;
    for (;;) {
      if (Date.now() >= deadline) {
        return { checked, corrected, finished: false };
      }
      const bills = await db.bill.findMany({
        where: {
          congressNumber: congress,
          id: { gt: afterId },
          // Referrals and committee action leave a bill "introduced", which is
          // most of them.
          OR: [
            { currentStatus: { not: "introduced" } },
            { actions: { some: { actionType: null } } },
            {
              actions: {
                some: { actionType: { notIn: ["IntroReferral", "Committee"] } },
              },
            },
          ],
        },
        orderBy: { id: "asc" },
        take: CHUNK,
        select: {
          id: true,
          billId: true,
          billType: true,
          currentStatus: true,
          latestActionDate: true,
          actions: {
            select: {
              actionDate: true,
              text: true,
              actionType: true,
              chamber: true,
            },
          },
        },
      });

      for (const bill of bills) {
        const { corrected: status, lastRead } = checkStoredStatus(
          bill,
          bill.actions,
        );
        if (!status || !lastRead) continue;
        console.log(
          `[status-rules] ${bill.billId}: ${bill.currentStatus} → ${status}`,
        );
        await db.bill.update({
          where: { id: bill.id },
          data: {
            currentStatus: status,
            currentStatusDate: lastRead,
            // Scored first in this run, as after any status change.
            momentumComputedAt: null,
          },
        });
        corrected++;
      }
      checked += bills.length;
      if (bills.length < CHUNK) break;
      afterId = bills[bills.length - 1].id;
    }

    const cursor = getCongressStartDate(congress);
    await db.ingestCursor.upsert({
      where: { key: STATUS_RULES },
      create: { key: STATUS_RULES, cursor },
      update: { cursor },
    });
    last = congress;
  }
}
