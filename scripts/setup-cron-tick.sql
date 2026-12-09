-- One-time setup on the production Supabase database: call govroll's
-- /api/cron/tick every 5 minutes, which runs the ingest schedule in
-- src/lib/cron-schedule.ts. Run it in the Supabase SQL editor (or through the
-- Supabase MCP), top to bottom. Safe to re-run: cron.schedule replaces a job
-- of the same name.
--
-- Why pg_cron on Supabase:
--   - GitHub Actions schedules stopped being a scheduler: by Dec 2026 GitHub
--     ran each ingest endpoint about once a day, whatever the cron said.
--   - Cloud Scheduler's free tier is 3 jobs per billing account, and
--     govroll's billing account is shared with another project; one job past
--     that costs money, and the billing kill switch stops the site once
--     the month's cost passes $1.
--   - pg_cron and pg_net cost nothing extra, and the database the jobs need is
--     the one calling them, so this adds no new way to fail.
--
-- Why the run.app URL: a tick can run up to 285s, and Cloudflare cuts proxied
-- requests at about 125s. Same URL as the GOVROLL_BASE_URL repo variable.

-- 1. Extensions. Both are available on the project; neither was installed as
--    of Dec 2026. Vault is already installed.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- 2. The cron secret, in Vault. Run ONCE by hand with the real CRON_SECRET
--    from the Cloud Run service's environment (never commit it):
--
--      select vault.create_secret(
--        '<CRON_SECRET>',
--        'govroll_cron_secret',
--        'Bearer token for govroll /api/cron/tick'
--      );
--
--    When CRON_SECRET is rotated:
--
--      select vault.update_secret(
--        (select id from vault.secrets where name = 'govroll_cron_secret'),
--        '<new CRON_SECRET>'
--      );

-- 3. The tick. pg_net waits up to 295s for the answer (the tick answers by
--    285s; Cloud Run gives up at 300s). If the secret is missing the request
--    goes out without it and the site answers 401, which shows in
--    net._http_response.
select cron.schedule(
  'govroll-tick',
  '*/5 * * * *',
  $tick$
    select net.http_get(
      url := 'https://govroll-458661638149.us-west1.run.app/api/cron/tick',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || (
          select decrypted_secret from vault.decrypted_secrets
          where name = 'govroll_cron_secret'
        )
      ),
      timeout_milliseconds := 295000
    );
  $tick$
);

-- 4. pg_cron keeps a row per run (288 a day); keep a week of them.
select cron.schedule(
  'govroll-tick-history-cleanup',
  '17 4 * * *',
  $cleanup$
    delete from cron.job_run_details where end_time < now() - interval '7 days';
  $cleanup$
);

-- Checks:
--   Did pg_cron fire?
--     select jobid, status, start_time, return_message
--     from cron.job_run_details order by start_time desc limit 5;
--   What did the site answer? (pg_net keeps responses for 6 hours)
--     select id, status_code, timed_out, error_msg, left(content, 300)
--     from net._http_response order by created desc limit 5;
--   What ran, and how did it go?
--     select name, "lastStatus", "lastSuccessAt", "lastDurationMs",
--            "consecutiveFailures", round("periodBusySeconds") as busy_s
--     from "CronJob" order by name;
--   What's due right now (claims nothing): GET /api/cron/tick?dryRun=1
--
-- Pause the schedule:   select cron.unschedule('govroll-tick');
-- Resume it:            re-run step 3.
