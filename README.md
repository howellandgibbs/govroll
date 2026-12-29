# Govroll

It's Congress, finally readable.

Govroll is a civic transparency platform that makes legislation accessible to everyday people. Track bills, see how your representatives vote, and engage with the legislative process.

**Production:** [govroll.com](https://govroll.com)

## Tech Stack

- **Framework:** Next.js 16 (App Router)
- **Database:** PostgreSQL via Prisma (with `@prisma/adapter-pg`)
- **Auth:** Supabase Auth
- **Hosting:** Google Cloud Run (us-west1) behind Cloudflare (proxy, WAF, edge cache)
- **AI:** OpenAI + Anthropic (bill chat)
- **Payments:** Stripe (donations)
- **Data Sources:** Congress.gov API; House Clerk and Senate roll-call XML (Voteview as the Senate fallback); unitedstates/congress-legislators for the member roster

## Local Development

### Prerequisites

- Node.js 22 (`.nvmrc`; Prisma 7 breaks on Node 23)
- Docker (for local PostgreSQL)

### Setup

```bash
# 1. Install dependencies
npm install

# 2. Copy environment template and fill in your values
cp .env.example .env

# 3. Start local PostgreSQL
docker compose up -d

# 4. Run database migrations
npx prisma migrate deploy

# 5. Seed with sample data
npm run db:seed

# 6. Start dev server
npm run dev
```

The app runs at **http://localhost:1776**.

### Useful Commands

| Command                  | Description                                 |
| ------------------------ | ------------------------------------------- |
| `npm run dev`            | Start dev server on port 1776               |
| `npm run db:seed`        | Seed local DB with sample data              |
| `npm run db:reset`       | Reset DB and re-run all migrations          |
| `npm run db:studio`      | Open Prisma Studio (DB browser)             |
| `npm run lint`           | Run ESLint                                  |
| `npx prisma migrate dev` | Create a new migration after schema changes |

### Data Backfill Scripts

To populate your local DB with real data from legislative APIs:

```bash
npx tsx src/scripts/fetch-representatives.ts      # ~5s, no API key needed
npx tsx src/scripts/fetch-bills.ts                 # ~3min, no API key needed
npx tsx src/scripts/fetch-bill-text.ts --limit 20  # ~1min, needs CONGRESS_DOT_GOV_API_KEY
npx tsx src/scripts/fetch-bill-actions.ts          # ~2min, needs CONGRESS_DOT_GOV_API_KEY
npx tsx src/scripts/fetch-votes.ts                 # ~15min, no API key needed
```

## Environment Strategy

| File           | Committed | Purpose                                     |
| -------------- | --------- | ------------------------------------------- |
| `.env.example` | Yes       | Template with placeholder values            |
| `.env`         | No        | Local dev config (copy from `.env.example`) |
| Cloud Run env  | N/A       | Production secrets (see below)              |

There is no staging environment. All changes go directly from local dev to production via `main` branch pushes.

### Production secrets

```bash
GCP_PROJECT=govroll-web-261112 scripts/set-cloud-run-secrets.sh [NAME ...]
```

This prompts for each value without echoing it, merges the answers into the Cloud Run service's environment (blank keeps the current value), and deploys a new revision. Deploys from `main` keep the service's env as it is. The three `NEXT_PUBLIC_*` values are inlined into the browser bundle at build time, so they are repo variables, not secrets.

## Deployment

Merges to `main` deploy themselves: once CI passes on `main`, `.github/workflows/deploy.yml` builds the Docker image (Next.js `standalone` output), pushes it to Artifact Registry and deploys it to the `govroll` Cloud Run service, signing in to Google Cloud through workload identity federation. `scripts/deploy-cloud-run.sh` is the manual fallback.

Never pass `--ingress` to `gcloud run deploy`. The billing kill switch (below) stops the site by setting ingress to internal-only, and a deploy without `--ingress` keeps whatever is set, so a merge can't quietly reopen a stopped site.

### Database migrations

Neither the build nor the deploy runs `prisma migrate deploy`.
Migrations apply manually via the Supabase MCP in the agent loop:

```
mcp__supabase__apply_migration(name, query)
```

Then record the apply in the Prisma tracker so future tooling sees the
schema as in-sync:

```sql
INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, started_at, applied_steps_count)
VALUES (gen_random_uuid()::text, '<sha256 of migration.sql>', NOW(), '<dir-name>', NOW(), 1);
```

CI guards this with the **Migration tracker drift** job
(`.github/workflows/ci.yml`) — every push and PR to `main` runs
`npm run db:migrate:check` against the prod tracker. The job fails if:

- A migration directory exists without a tracker row (forgot to apply)
- A tracker row exists without a directory (deleted-but-applied migration)
- Tracker checksum disagrees with `sha256(migration.sql)` (file edited
  post-apply, which Prisma forbids)

**One-time setup**: add `PROD_DATABASE_URL` to repo Secrets — Settings →
Secrets and variables → Actions. Use the Supavisor _direct_ connection
string (port 5432) so the read of `_prisma_migrations` doesn't go
through the pooler. Read-only credentials are sufficient.

This check existed because PR #55 (2026-04-27) shipped a migration that
was never applied — the thumbs-up/-down endpoint silently returned 500
for 3 days before anyone noticed. We never want to learn about a missed
migration from a user's broken click again.

### Sign-in check

`.github/workflows/sign-in-check.yml` clicks "Continue with Google" on www.govroll.com daily and after each deploy, and fails if Google's sign-in page doesn't open or the pages people return through send them anywhere but the site. In Dec 2026 Google changed its button and broke sign-in with no deploy on our side, so PR checks alone can't cover it. Run it by hand from `Actions → Sign-in check`.

### Ingestion (pg_cron tick)

Supabase `pg_cron` calls `/api/cron/tick` every 5 minutes (job `govroll-tick`, set up by `scripts/setup-cron-tick.sql`). The tick runs whichever jobs are due under the schedule in `src/lib/cron-schedule.ts`, side by side in one request, and records each run in the `CronJob` table (last status, duration, response, and the month's busy seconds). Every job is an idempotent, `CRON_SECRET`-gated endpoint under `/api/cron/`. The tick calls the `run.app` URL, not govroll.com, because a tick can run up to 285 s and Cloudflare cuts proxied requests at about 125 s.

| Endpoint                            | Cadence                   | Purpose                                        |
| ----------------------------------- | ------------------------- | ---------------------------------------------- |
| `/api/cron/compute-congress-status` | every 30 min              | In-session / recess / break detector           |
| `/api/cron/fetch-votes`             | hourly                    | Recorded roll-call votes (cursor + 2d overlap) |
| `/api/cron/backfill-bill-actions`   | hourly, after fetch-votes | Status / action history for active bills       |
| `/api/cron/compute-momentum`        | hourly, after actions     | Recomputes alive/dormant/dead signal           |
| `/api/cron/ingest-health`           | hourly, after momentum    | Stall and budget watchdog (pages on breaches)  |
| `/api/cron/evaluate-budget`         | hourly                    | Recomputes AI budget gate                      |
| `/api/cron/fetch-representatives`   | hourly                    | Who is in office, and who has left             |
| `/api/cron/backfill-bill-text`      | every 2h                  | Missing bill text; re-reads changed bills      |
| `/api/cron/fetch-bills`             | every 3h                  | New bills since our latest                     |
| `/api/cron/backfill-cosponsors`     | every 3h                  | Individual cosponsor rows                      |
| `/api/cron/refresh-bill-metadata`   | every 4h, 55 s deadline   | Sponsor / policyArea / CRS summary refresh     |
| `/api/cron/backfill-missing-bills`  | every 6h, 180 s deadline  | Imports bills Congress.gov lists and we lack   |
| `/api/cron/cleanup-expired-cache`   | daily 03:00 UTC           | Sweeps expired AiResponseCache rows            |
| `/api/cron/embed-large-bills`       | not scheduled (manual)    | Chat RAG embeddings for large bills            |

The AI precompute crons (`generate-change-summaries`, `generate-bill-explainers`,
`generate-section-captions`) exist as endpoints but are not on any schedule —
manual-only since `937d70f` killed pre-launch precompute spend. AI for those
features now runs lazily on user action.

`maxDuration` does nothing on Cloud Run, so a job that calls a slow upstream needs its own deadline (see `refresh-bill-metadata`). Jobs sharing a tick cost about as much busy time as the longest of them.

**GitHub Actions** (`.github/workflows/ingest.yml`) no longer schedules ingest; by Dec 2026 it ran each trigger about once a day. It keeps two jobs:

- a scheduled `ingest-health` call from outside, which pages when the tick has stopped or the site doesn't answer (a tick can't report its own absence);
- **manual runs** of any endpoint: `Actions → ingest → Run workflow → pick endpoint`. They start at once and bypass the tick's job claims, which is harmless because every endpoint is idempotent.

It needs the repo secret `CRON_SECRET` (matching Cloud Run's) and the repo variable `GOVROLL_BASE_URL` (the `run.app` URL, no trailing slash).

`fetch-votes` also takes an optional `since` (YYYY-MM-DD) input for a deep
backfill — it walks day-by-day from that date and advances its `IngestCursor`
per day, so a backfill larger than one run's budget resumes on the next run
(the hourly tick continues it until it catches up to the present).

### Cost guards

The site is meant to stay inside free tiers: Cloud Run gives 180,000 vCPU-seconds and 1 GB of egress a month, and outbound traffic is the limit real traffic hits first.

- **Billing kill switch** (`scripts/setup-billing-kill-switch.sh`, `infra/billing-kill-switch/`): a Cloud Billing budget publishes the month's cost to Pub/Sub. Past the limit (default $1) the switch sets the service's ingress to internal-only, and it reopens the site when a new month starts. Emails go out at 10%, 50% and 100%. At $0 it closed the site for 12 hours on Dec 9 2026 over about a cent.
- **Cron busy budget:** `ingest-health` pages when the tick's busy seconds project past `CRON_BUSY_BUDGET_SECONDS` (72,000, 40% of the free tier) for the month.
- **Cloudflare edge cache:** public pages send `public, s-maxage` (`src/lib/edge-cache.ts`), and a Cloudflare cache rule honours it, so repeat views never reach Cloud Run. RSC requests, cookie-holders on `/` and any 5xx stay private.
- **Cloudflare WAF:** custom rules block or challenge scrapers (Chinese cloud networks and country CN, and the Chrome/152 residential-proxy scraper of Dec 2026). Keep verified search and AI search bots allowed.

## Architecture Notes

- **API routes** live in `src/app/api/`. Protected routes use `getAuthenticatedUserId()` from `src/lib/auth.ts`.
- **Admin endpoints** (`/api/admin/*`) require the `ADMIN_API_KEY` header.
- **AI chat** is budget-gated: if monthly AI spend exceeds donation income, chat is automatically disabled. See `src/lib/budget.ts` and `src/lib/ai-gate.ts`.
- **Bill data** flows: Congress.gov (bills, text, actions, metadata), House Clerk and Senate roll-call XML (votes, with Voteview as the Senate fallback), and congress-legislators (members). The pg_cron tick keeps them in sync.
