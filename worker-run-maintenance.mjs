// Bounded maintenance for public.worker_runs.
// Local synthetic tests drive this with a fake request function. It does not open
// a connection by itself and it does not change the worker_runs check constraint.
// Allowed statuses remain running, completed, partial, and failed. A stuck run is
// marked failed, with last_error explaining that it was abandoned.

const workerRunIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const workerRunRetentionDays = 30;
export const workerRunAbandonAfterMinutes = 15;
export const workerRunMaintenanceBatchSize = 100;
export const workerRunMaintenanceMaxBatches = 10;
export const workerRunRetentionUtcHour = 4;
export const workerRunAbandonedError = "abandoned: worker run stayed running past the stale timeout";

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(Math.trunc(number), max));
}

function isWorkerRunId(value) {
  return workerRunIdPattern.test(String(value || ""));
}

export function isWorkerRunRetentionWindow(now, hour = workerRunRetentionUtcHour) {
  return now.getUTCHours() === hour;
}

async function readRows(request, pathname) {
  const body = await request(pathname, { method: "GET" });
  if (!Array.isArray(body)) return null;
  return body;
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

/**
 * Abandon stale running rows and delete expired rows in short primary-key batches.
 * Each request is its own statement, so a batch does not hold a lock across the
 * select. Deletes are by id list, never an unbounded started_at filter. The newest
 * run is kept even when it is older than the retention window, because the app
 * reads that row for dispatcher status.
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
    reason: ""
  };
  if (options.enabled === false) {
    return { ...result, skipped: true, ready: false, reason: "disabled" };
  }
  if (typeof options.request !== "function") {
    return { ...result, ok: false, skipped: true, ready: false, reason: "no-request" };
  }

  const request = options.request;
  const batchSize = clampInt(options.batchSize, workerRunMaintenanceBatchSize, 1, 200);
  const maxBatches = clampInt(options.maxBatches, workerRunMaintenanceMaxBatches, 1, 20);
  // Floor stays above the 300s Vercel function limit so an in-flight tick is not abandoned.
  const abandonMinutes = clampInt(options.abandonAfterMinutes, workerRunAbandonAfterMinutes, 10, 24 * 60);
  const retentionDays = clampInt(options.retentionDays, workerRunRetentionDays, 1, 3650);
  const retentionHour = clampInt(options.retentionUtcHour, workerRunRetentionUtcHour, 0, 23);
  const abandonBefore = new Date(now.getTime() - abandonMinutes * 60 * 1000).toISOString();
  const retainBefore = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

  let stale;
  try {
    stale = await readRows(
      request,
      `/worker_runs?select=id,status,started_at&status=eq.running&started_at=lt.${encodeURIComponent(abandonBefore)}&order=started_at.asc&limit=${batchSize}`
    );
  } catch {
    return { ...result, ok: false, skipped: true, ready: false, reason: "abandon-failed" };
  }
  if (stale == null) {
    return { ...result, skipped: true, ready: false, reason: "ledger-unavailable" };
  }

  const staleIds = boundedIds(stale, { limit: batchSize });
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
    } catch {
      result.ok = false;
      result.reason = "abandon-failed";
    }
  }

  if (!isWorkerRunRetentionWindow(now, retentionHour)) {
    if (!result.reason) result.reason = "outside-retention-window";
    return result;
  }
  result.retentionDue = true;

  let latest;
  try {
    latest = await readRows(request, "/worker_runs?select=id&order=started_at.desc&limit=1");
  } catch {
    return { ...result, ok: false, ready: false, reason: "retention-failed" };
  }
  if (latest == null) {
    return { ...result, ready: false, reason: "ledger-unavailable" };
  }
  const protectedId = latest[0] && isWorkerRunId(latest[0].id) ? String(latest[0].id) : "";
  result.protectedLatest = Boolean(protectedId);

  for (let batch = 0; batch < maxBatches; batch += 1) {
    let old;
    try {
      old = await readRows(
        request,
        `/worker_runs?select=id,started_at&started_at=lt.${encodeURIComponent(retainBefore)}&order=started_at.asc&limit=${batchSize}`
      );
    } catch {
      result.ok = false;
      result.reason = "retention-failed";
      break;
    }
    if (old == null) {
      result.ready = false;
      result.ok = false;
      result.reason = "ledger-unavailable";
      break;
    }
    if (!old.length) break;
    const ids = boundedIds(old, { protectedId, limit: batchSize });
    if (!ids.length) break;
    try {
      await request(`/worker_runs?id=in.(${ids.map(encodeURIComponent).join(",")})`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" }
      });
    } catch {
      result.ok = false;
      result.reason = "retention-failed";
      break;
    }
    result.deleted += ids.length;
    result.batches += 1;
    if (old.length < batchSize) break;
  }
  return result;
}
