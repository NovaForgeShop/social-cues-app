-- worker_runs lookup indexes for the per-minute cron maintenance pass.
-- Idempotent. Safe to re-run. Does not rewrite rows or change the status check.
--
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction block. Supabase
-- migration runners and any session that issued BEGIN wrap this file in a
-- transaction, so the statements below intentionally omit CONCURRENTLY.
--
-- On a live database, apply these outside a transaction instead so the build
-- does not lock writes on public.worker_runs:
--
--   create index concurrently if not exists worker_runs_running_started_idx
--     on public.worker_runs (started_at)
--     where status = 'running';
--
--   create index concurrently if not exists worker_runs_started_idx
--     on public.worker_runs (started_at desc);

-- Stuck-run lookup:
--   status = 'running' AND started_at < :abandon_before
--   ORDER BY started_at ASC
--   LIMIT :batch
-- A partial index keeps the per-minute scan on the few running rows.
create index if not exists worker_runs_running_started_idx
  on public.worker_runs (started_at)
  where status = 'running';

-- Retention deletes and the dispatcher status read:
--   started_at < :retain_before ORDER BY started_at ASC LIMIT :batch
--   ORDER BY started_at DESC LIMIT 1
-- Postgres scans this btree in either direction, so one index serves both.
create index if not exists worker_runs_started_idx
  on public.worker_runs (started_at desc);
