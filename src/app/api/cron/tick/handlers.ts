/**
 * The route handler behind each scheduled job, keyed by CRON_JOBS name. The
 * tick calls these in-process; cron-schedule.test.ts checks that every
 * scheduled job has one.
 */
import type { CronHandler } from "@/lib/cron-tick";
import { GET as backfillBillActions } from "../backfill-bill-actions/route";
import { GET as backfillBillText } from "../backfill-bill-text/route";
import { GET as backfillCosponsors } from "../backfill-cosponsors/route";
import { GET as backfillMissingBills } from "../backfill-missing-bills/route";
import { GET as cleanupExpiredCache } from "../cleanup-expired-cache/route";
import { GET as computeCongressStatus } from "../compute-congress-status/route";
import { GET as computeMomentum } from "../compute-momentum/route";
import { GET as evaluateBudget } from "../evaluate-budget/route";
import { GET as fetchBills } from "../fetch-bills/route";
import { GET as fetchRepresentatives } from "../fetch-representatives/route";
import { GET as fetchVotes } from "../fetch-votes/route";
import { GET as ingestHealth } from "../ingest-health/route";
import { GET as refreshBillMetadata } from "../refresh-bill-metadata/route";

export const CRON_HANDLERS: Readonly<Record<string, CronHandler>> = {
  "backfill-bill-actions": backfillBillActions,
  "backfill-bill-text": backfillBillText,
  "backfill-cosponsors": backfillCosponsors,
  "backfill-missing-bills": backfillMissingBills,
  "cleanup-expired-cache": cleanupExpiredCache,
  "compute-congress-status": computeCongressStatus,
  "compute-momentum": computeMomentum,
  "evaluate-budget": evaluateBudget,
  "fetch-bills": fetchBills,
  "fetch-representatives": fetchRepresentatives,
  "fetch-votes": fetchVotes,
  "ingest-health": ingestHealth,
  "refresh-bill-metadata": refreshBillMetadata,
};
