-- Runtime state for the /api/cron/tick dispatcher: one row per scheduled job,
-- plus a "tick" heartbeat row. The schedule lives in code
-- (src/lib/cron-schedule.ts); the tick creates rows on first claim.
CREATE TABLE "CronJob" (
    "name" TEXT NOT NULL,
    "lastSlotAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "lastStartedAt" TIMESTAMP(3),
    "lastFinishedAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastHttpStatus" INTEGER,
    "lastDurationMs" INTEGER,
    "lastResponse" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "periodStart" TIMESTAMP(3),
    "periodBusySeconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CronJob_pkey" PRIMARY KEY ("name")
);

-- Project stance: RLS on every public-schema table (see
-- 20260430120000_enable_rls_on_new_tables). Only the app's own connection
-- reads and writes it; no policies means no anon access via PostgREST.
ALTER TABLE "CronJob" ENABLE ROW LEVEL SECURITY;
