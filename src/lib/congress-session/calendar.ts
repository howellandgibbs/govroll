import { PrismaClient } from "@/generated/prisma/client";
import type { ScheduleWindow } from "./schedule";
import type { Chamber } from "./types";

/** A chamber's published days off, oldest first (seed-calendar.ts writes them). */
export async function getScheduleWindows(
  prisma: PrismaClient,
  chamber: Chamber,
): Promise<ScheduleWindow[]> {
  const rows = await prisma.congressRecess.findMany({
    where: { chamber },
    orderBy: { startDate: "asc" },
    select: { startDate: true, endDate: true, label: true },
  });
  // `@db.Date` columns come back as midnight UTC, so the date part of the ISO
  // string is the stored day as is.
  return rows.map((r) => ({
    startDate: r.startDate.toISOString().slice(0, 10),
    endDate: r.endDate.toISOString().slice(0, 10),
    label: r.label,
  }));
}
