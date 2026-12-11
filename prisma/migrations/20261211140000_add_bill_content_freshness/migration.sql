-- Re-reading bills Congress has changed (src/lib/stale-bill-content.ts).
--
-- congressUpdatedAt: when Congress.gov last changed the bill's record (the bill
-- feed's `updateDate`, a UTC day). fetch-bills fills it in as bills change;
-- until then their latest action stands in for it.
--
-- contentReadAt: when we last read the bill's title, summary and text, all
-- three without an error.
ALTER TABLE "Bill"
  ADD COLUMN "congressUpdatedAt" TIMESTAMP(3),
  ADD COLUMN "contentReadAt" TIMESTAMP(3);

-- A text fetch has always read the title and summary too, so a bill fetched
-- since its latest action is up to date. The rest stay NULL: due for a re-read.
-- Only this Congress's: an ended one's bills are hardly ever re-read.
UPDATE "Bill"
SET "contentReadAt" = "textFetchAttemptedAt"
WHERE "congressNumber" >= 119
  AND "currentStatus" <> 'introduced'
  AND "textFetchAttemptedAt" >= "latestActionDate" + INTERVAL '1 day';
