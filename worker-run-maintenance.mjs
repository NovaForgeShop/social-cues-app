// Bounded maintenance for public.worker_runs.
// Local synthetic tests drive this with a fake request function. It does not open
// a connection by itself and it does not change the worker_runs check constraint.
// Allowed statuses remain running, completed, partial, and failed. A stuck run is
// marked failed, with last_error explaining that it was abandoned.
//
// The stuck-run read is the partial index in SUPABASE-WORKER-RUNS-MAINTENANCE.sql:
//   status = 'running' AND started_at < cutoff ORDER BY started_at ASC LIMIT n
// Retention deletes one bounded batch of the oldest expired rows on a throttled
// cadence, addressed by primary key. A failure here is a result flag, never a throw,
// so the cron tick can keep claiming jobs.

const workerRunIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const workerRunRetentionDays = 30;
export const workerRunAbandonAfterMinutes = 15;
export const workerRunMaintenanceBatchSize = 300;
export const workerRunStuckBatchSize = 50;
export const workerRunMaintenanceMaxBatches = 1;
export const workerRunRetentionIntervalMinutes = 10;
export const workerRunMaintenanceTimeoutMs = 8_000;
export const workerRunReadAttempts = 2;
export const workerRunAbandonedError = "abandoned: worker run stayed running past the stale timeout";

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(Math.trunc(number), max));
}

function isWorkerRunId(value) {
  return workerRunIdPattern.test(String(value || ""));
}

export function isWorkerRunRetentionDue(now, intervalMinutes = workerRunRetentionIntervalMinutes) {
  const interval = clampInt(intervalMinutes, workerRunRetentionIntervalMinutes, 1, 60);
  return now.getUTCMinutes() % interval === 0;
}

export function isRetryableWorkerRunReadError(error) {
  const name = String(error?.name || "");
  if (name === "TimeoutError" || name === "AbortError") return true;
  const message = String(error?.message || error);
  // Statement timeouts (500 / 57014) are not retried: a second scan would add load.
  // Gateway and transport failures are safe to retry once because the read is idempotent.
  if (/\bSupabase (?:408|502|503|504)\b/.test(message)) return true;
  if (/fetch failed|network|ECONNRESET|ETIMEDOUT|socket hang up|und_err/i.test(message)) return true;
  return false;
}

function errorDetail(error) {
  return String(error?.message || error || "").replace(/\s+/g, " ").slice(0, 300);
}

export function workerRunStuckQuery({ abandonBefore, limit }) {
  return `/worker_runs?select=id,status,started_at&status=eq.running&started_at=lt.${encodeURIComponent(abandonBefore)}&order=started_at.asc&limit=${limit}`;
}

export function workerRunExpiredQuery({ retainBefore, limit }) {
  return `/worker_runs?select=id,started_at&started_at=lt.${encodeURIComponent(retainBefore)}&order=started_at.asc&limit=${limit}`;
}

async function readRows(request, pathname, attempts) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const body = await request(pathname, { method: "GET" });
      if (!Array.isArray(body)) return { rows: null, error: null };
      return { rows: body, error: null };
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isRetryableWorkerRunReadError(error)) break;
    }
  }
  return { rows: null, error: lastError };
}

function boundedIds(rows, { protectedId = "", limit = workerRunMaintenanceBatchSize } = {}) {
  const ids = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.id || "");
    if (!isWorkerRunId(id) || id === protectedId || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

function noteFailure(result, reason, error) {
  result.ok = false;
  result.failures.push(reason);
  if (!result.reason) result.reason = reason;
  const detail = errorDetail(error);
  if (detail) result.detail = result.detail ? `${result.detail}; ${detail}`.slice(0, 300) : detail;
}

/**
 * Abandon stale running rows and delete one small batch of expired rows.
 * Reads that do not depend on each other run together. Writes stay on primary
 * keys. The newest run is kept even when it is older than the retention window,
 * because the app reads that row for dispatcher status. Request failures are
 * recorded and do not throw.
 */
export async function maintainWorkerRuns(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  if (Number.isNaN(now.getTime())) throw new TypeError("worker run maintenance requires a valid clock");
  const result = {
    ok: true,
    skipped: false,
    ready: true,
    abandoned: 0,
    deleted: 0,
    batches: 0,
    retentionDue: false,
    protectedLatest: false,
    reason: "",
    detail: "",
    failures: []
  };
  if (options.enabled === false) {
    return { ...result, skipped: true, ready: false, reason: "disabled" };
  }
  if (typeof options.request !== "function") {
    return { ...result, ok: false, skipped: true, ready: false, reason: "no-request" };
  }

  const request = options.request;
  const batchSize = clampInt(options.batchSize, workerRunMaintenanceBatchSize, 1, 500);
  const stuckLimit = Math.min(batchSize, clampInt(options.stuckBatchSize, workerRunStuckBatchSize, 1, 100));
  const maxBatches = clampInt(options.maxBatches, workerRunMaintenanceMaxBatches, 1, 5);
  const readAttempts = clampInt(options.readAttempts, workerRunReadAttempts, 1, 2);
  // Floor stays above the 300s Vercel function limit so an in-flight tick is not abandoned.
  const abandonMinutes = clampInt(options.abandonAfterMinutes, workerRunAbandonAfterMinutes, 10, 24 * 60);
  const retentionDays = clampInt(options.retentionDays, workerRunRetentionDays, 1, 3650);
  const retentionInterval = clampInt(options.retentionIntervalMinutes, workerRunRetentionIntervalMinutes, 1, 60);
  const abandonBefore = new Date(now.getTime() - abandonMinutes * 60 * 1000).toISOString();
  const retainBefore = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const retentionDue = isWorkerRunRetentionDue(now, retentionInterval);
  result.retentionDue = retentionDue;

  const stuckRead = readRows(request, workerRunStuckQuery({ abandonBefore, limit: stuckLimit }), readAttempts);
  const expiredRead = retentionDue
    ? readRows(request, workerRunExpiredQuery({ retainBefore, limit: batchSize }), readAttempts)
    : Promise.resolve(null);
  const [stale, expired] = await Promise.all([stuckRead, expiredRead]);

  if (stale.error) noteFailure(result, "abandon-failed", stale.error);
  else if (stale.rows == null) {
    result.ready = false;
    noteFailure(result, "ledger-unavailable");
  }
  else {
    const staleIds = boundedIds(stale.rows, { limit: stuckLimit });
    if (staleIds.length) {
      try {
        const updated = await request(
          `/worker_runs?id=in.(${staleIds.map(encodeURIComponent).join(",")})&status=eq.running`,
          {
            method: "PATCH",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({
              status: "failed",
              completed_at: now.toISOString(),
              last_error: workerRunAbandonedError
            })
          }
        );
        result.abandoned = Array.isArray(updated) ? updated.length : staleIds.length;
      } catch (error) {
        noteFailure(result, "abandon-failed", error);
      }
    }
  }

  if (!retentionDue) {
    if (!result.reason) result.reason = "retention-not-due";
    return result;
  }

  let protectedId = "";
  let protectedLoaded = false;
  let nextExpired = expired;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const page = batch === 0
      ? nextExpired
      : await readRows(request, workerRunExpiredQuery({ retainBefore, limit: batchSize }), readAttempts);
    if (!page || page.error) {
      noteFailure(result, "retention-failed", page?.error);
      break;
    }
    if (page.rows == null) {
      result.ready = false;
      noteFailure(result, "ledger-unavailable");
      break;
    }
    if (!page.rows.length) break;
    const candidateIds = boundedIds(page.rows, { limit: batchSize });
    if (!candidateIds.length) break;
    if (!protectedLoaded) {
      const latest = await readRows(request, "/worker_runs?select=id&order=started_at.desc&limit=1", readAttempts);
      protectedLoaded = true;
      if (latest.error || latest.rows == null) {
        result.ready = latest.rows == null ? false : result.ready;
        noteFailure(result, latest.error ? "retention-failed" : "ledger-unavailable", latest.error);
        break;
      }
      protectedId = latest.rows[0] && isWorkerRunId(latest.rows[0].id) ? String(latest.rows[0].id) : "";
      result.protectedLatest = Boolean(protectedId);
    }
    const ids = candidateIds.filter(id => id !== protectedId);
    if (!ids.length) break;
    try {
      await request(`/worker_runs?id=in.(${ids.map(encodeURIComponent).join(",")})`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" }
      });
    } catch (error) {
      noteFailure(result, "retention-failed", error);
      break;
    }
    result.deleted += ids.length;
    result.batches += 1;
    if (page.rows.length < batchSize) break;
  }
  return result;
}
