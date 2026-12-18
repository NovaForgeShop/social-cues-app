// worker_runs retention and stale-run repair. Local synthetic ledger only.
// Run from the repository root: node --test worker-run-maintenance.contract.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  isRetryableWorkerRunReadError,
  isWorkerRunRetentionDue,
  maintainWorkerRuns,
  workerRunAbandonedError,
  workerRunAbandonAfterMinutes,
  workerRunExpiredQuery,
  workerRunMaintenanceBatchSize,
  workerRunMaintenanceMaxBatches,
  workerRunMaintenanceTimeoutMs,
  workerRunReadAttempts,
  workerRunRetentionDays,
  workerRunRetentionIntervalMinutes,
  workerRunStuckBatchSize,
  workerRunStuckQuery
} from "./worker-run-maintenance.mjs";

const server = readFileSync(new URL("./server.mjs", import.meta.url), "utf8");
const workerSql = readFileSync(new URL("./SUPABASE-DURABLE-WORKERS.sql", import.meta.url), "utf8");
const maintenanceSql = readFileSync(new URL("./SUPABASE-WORKER-RUNS-MAINTENANCE.sql", import.meta.url), "utf8");

function uuid(n) {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function createLedger(rows, hooks = {}) {
  const calls = [];
  const table = rows.map(row => ({ ...row }));
  async function request(pathname, options = {}) {
    const method = options.method || "GET";
    calls.push({ pathname, method, body: options.body || "" });
    if (method === "GET" && hooks.failRead?.times > 0) {
      hooks.failRead.times -= 1;
      const error = new Error(hooks.failRead.message || "synthetic read failure");
      error.name = hooks.failRead.name || "Error";
      throw error;
    }
    if (hooks.fail === method) throw new Error("synthetic ledger failure");
    const params = new URL(pathname, "http://ledger.local").searchParams;
    if (method === "GET") {
      let matched = table.slice();
      if (params.get("status") === "eq.running") matched = matched.filter(row => row.status === "running");
      const started = params.get("started_at") || "";
      if (started.startsWith("lt.")) {
        const cutoff = decodeURIComponent(started.slice(3));
        matched = matched.filter(row => String(row.started_at) < cutoff);
      }
      const order = params.get("order") || "";
      if (order.startsWith("started_at.desc")) matched.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)) || String(b.id).localeCompare(String(a.id)));
      if (order.startsWith("started_at.asc")) matched.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)) || String(a.id).localeCompare(String(b.id)));
      const limit = Number(params.get("limit") || matched.length);
      const selected = matched.slice(0, limit).map(row => ({ ...row }));
      if (hooks.completeOnStaleRead && pathname.includes("status=eq.running")) {
        for (const row of table) {
          if (selected.some(item => item.id === row.id)) row.status = "completed";
        }
      }
      return selected;
    }
    const idFilter = params.get("id") || "";
    assert.match(idFilter, /^in\.\(/, "writes address primary keys, not an open started_at filter");
    const ids = idFilter.slice(4, -1).split(",").filter(Boolean).map(decodeURIComponent);
    if (method === "PATCH") {
      const patch = JSON.parse(options.body);
      assert.equal(patch.status, "failed");
      assert.equal(params.get("status"), "eq.running");
      const updated = [];
      for (const row of table) {
        if (!ids.includes(row.id) || row.status !== "running") continue;
        Object.assign(row, patch);
        updated.push({ ...row });
      }
      return updated;
    }
    if (method === "DELETE") {
      for (let index = table.length - 1; index >= 0; index -= 1) {
        if (ids.includes(table[index].id)) table.splice(index, 1);
      }
      return null;
    }
    throw new Error("unexpected method " + method);
  }
  return { request, calls, table };
}

const insideWindow = new Date("2026-12-17T04:30:00.000Z");
const outsideWindow = new Date("2026-12-17T05:01:00.000Z");
const outsideOldHourButDue = new Date("2026-12-17T17:10:00.000Z");

function row(id, startedAt, status = "completed", extra = {}) {
  return { id, started_at: startedAt, status, metadata: { discovery: "synthetic" }, ...extra };
}

test("retention is throttled through the day and the abandon timeout outlasts the function limit", () => {
  assert.equal(workerRunRetentionDays, 30);
  assert.equal(workerRunAbandonAfterMinutes, 15);
  assert.equal(workerRunRetentionIntervalMinutes, 10);
  assert.ok(workerRunMaintenanceBatchSize >= 200 && workerRunMaintenanceBatchSize <= 500);
  assert.equal(workerRunMaintenanceMaxBatches, 1);
  assert.ok(workerRunStuckBatchSize >= 1 && workerRunStuckBatchSize <= 100);
  assert.equal(workerRunReadAttempts, 2);
  assert.ok(workerRunMaintenanceTimeoutMs >= 1_000 && workerRunMaintenanceTimeoutMs <= 15_000);
  assert.equal(isWorkerRunRetentionDue(new Date("2026-12-17T04:00:00.000Z")), true);
  assert.equal(isWorkerRunRetentionDue(new Date("2026-12-17T04:30:00.000Z")), true);
  assert.equal(isWorkerRunRetentionDue(new Date("2026-12-17T04:31:00.000Z")), false);
  assert.equal(isWorkerRunRetentionDue(new Date("2026-12-17T17:10:00.000Z")), true);
  assert.equal(isWorkerRunRetentionDue(new Date("2026-12-17T17:11:00.000Z")), false);
  assert.ok(workerRunAbandonAfterMinutes * 60 > 300);
  assert.equal(isRetryableWorkerRunReadError(Object.assign(new Error("slow"), { name: "TimeoutError" })), true);
  assert.equal(isRetryableWorkerRunReadError(new Error("Supabase 504: upstream request timeout")), true);
  assert.equal(isRetryableWorkerRunReadError(new Error("Supabase 500: {\"code\":\"57014\"}")), false);
  assert.equal(isRetryableWorkerRunReadError(new Error("Supabase 400: bad filter")), false);
});

test("disabled maintenance makes no ledger request", async () => {
  let called = false;
  const result = await maintainWorkerRuns({
    enabled: false,
    now: insideWindow,
    request: () => { called = true; return []; }
  });
  assert.equal(called, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "disabled");
  assert.equal(result.abandoned, 0);
  assert.equal(result.deleted, 0);
});

test("a missing ledger is a no-op and does not write", async () => {
  const calls = [];
  const result = await maintainWorkerRuns({
    now: outsideWindow,
    request: async pathname => {
      calls.push(pathname);
      return null;
    }
  });
  assert.equal(result.ready, false);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "ledger-unavailable");
  assert.equal(calls.length, 1);
  assert.equal(result.abandoned, 0);
  assert.equal(result.deleted, 0);
});

test("fresh runs and rows inside 30 days stay; a stuck run inside the window is only marked failed", async () => {
  const ledger = createLedger([
    row(uuid(1), "2026-12-17T04:50:00.000Z", "running"),
    row(uuid(2), "2026-12-17T04:00:00.000Z", "running"),
    row(uuid(3), "2026-12-01T00:00:00.000Z", "completed"),
    row(uuid(4), "2026-12-17T04:29:00.000Z", "completed")
  ]);
  const result = await maintainWorkerRuns({ request: ledger.request, now: outsideWindow, batchSize: 10, maxBatches: 2 });
  assert.equal(result.retentionDue, false);
  assert.equal(result.deleted, 0);
  assert.equal(result.abandoned, 1);
  const stuck = ledger.table.find(item => item.id === uuid(2));
  assert.equal(stuck.status, "failed");
  assert.equal(stuck.last_error, workerRunAbandonedError);
  assert.equal(stuck.completed_at, outsideWindow.toISOString());
  assert.equal(stuck.metadata.discovery, "synthetic");
  assert.equal(ledger.table.find(item => item.id === uuid(1)).status, "running");
  assert.equal(ledger.table.length, 4);
  const again = await maintainWorkerRuns({ request: ledger.request, now: outsideWindow, batchSize: 10, maxBatches: 2 });
  assert.equal(again.abandoned, 0);
  assert.equal(again.deleted, 0);
  assert.equal(ledger.table.length, 4);
});

test("daily retention deletes expired rows in bounded primary-key batches and keeps the latest run", async () => {
  const rows = [row(uuid(1), "2026-12-17T04:29:00.000Z", "completed")];
  for (let index = 2; index <= 251; index += 1) {
    rows.push(row(uuid(index), `2026-10-01T00:${String(index % 60).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`, "completed"));
  }
  rows.push(row(uuid(252), "2026-10-22T12:00:00.000Z", "running", { note: "stuck since October" }));
  const ledger = createLedger(rows);
  const first = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 100, maxBatches: 2 });
  assert.equal(first.retentionDue, true);
  assert.equal(first.abandoned, 1);
  assert.equal(first.deleted, 200);
  assert.equal(first.batches, 2);
  assert.ok(ledger.table.some(item => item.id === uuid(1)));
  assert.equal(ledger.table.filter(item => item.started_at < "2026-11-17T04:30:00.000Z").length, 51);
  const deletes = ledger.calls.filter(call => call.method === "DELETE");
  assert.equal(deletes.length, 2);
  for (const call of deletes) {
    assert.match(call.pathname, /^\/worker_runs\?id=in\.\(/);
    assert.doesNotMatch(call.pathname, /started_at=/);
    const count = call.pathname.slice(call.pathname.indexOf("(") + 1, -1).split(",").filter(Boolean).length;
    assert.ok(count <= 100);
    assert.ok(count > 0);
  }
  const second = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 100, maxBatches: 2 });
  assert.equal(second.abandoned, 0);
  assert.equal(second.deleted, 51);
  assert.deepEqual(ledger.table.map(item => item.id), [uuid(1)]);
  const third = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 100, maxBatches: 2 });
  assert.equal(third.deleted, 0);
  assert.equal(third.abandoned, 0);
  assert.equal(ledger.table.length, 1);
});

test("the newest run is kept even when it is older than 30 days", async () => {
  const ledger = createLedger([
    row(uuid(9), "2026-10-22T12:00:00.000Z", "running")
  ]);
  const result = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 10, maxBatches: 3 });
  assert.equal(result.abandoned, 1);
  assert.equal(result.deleted, 0);
  assert.equal(ledger.table.length, 1);
  assert.equal(ledger.table[0].status, "failed");
  assert.match(ledger.table[0].last_error, /^abandoned:/);
});

test("cutoff is exclusive and a run that already finished is not overwritten", async () => {
  const cutoff = "2026-11-17T04:30:00.000Z";
  const abandonCutoff = "2026-12-17T04:15:00.000Z";
  const ledger = createLedger([
    row(uuid(1), cutoff, "completed"),
    row(uuid(2), "2026-11-17T04:29:59.000Z", "completed"),
    row(uuid(3), abandonCutoff, "running"),
    row(uuid(4), "2026-12-17T04:14:59.000Z", "running"),
    row(uuid(5), "2026-12-17T04:29:00.000Z", "completed")
  ], { completeOnStaleRead: true });
  const result = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 10, maxBatches: 3 });
  assert.equal(result.abandoned, 0);
  assert.equal(ledger.table.find(item => item.id === uuid(4)).status, "completed");
  assert.equal(ledger.table.find(item => item.id === uuid(4)).last_error, undefined);
  assert.equal(result.deleted, 1);
  assert.equal(ledger.table.some(item => item.id === uuid(2)), false);
  assert.equal(ledger.table.some(item => item.id === uuid(1)), true);
  assert.equal(ledger.table.some(item => item.id === uuid(3)), true);
});

test("non-uuid ids are never interpolated into a filter", async () => {
  const ledger = createLedger([
    row("not-a-uuid", "2026-10-01T00:00:00.000Z", "running"),
    row(uuid(1), "2026-12-17T04:29:00.000Z", "completed")
  ]);
  const result = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 10, maxBatches: 2 });
  assert.equal(result.abandoned, 0);
  assert.equal(result.deleted, 0);
  assert.equal(ledger.table.length, 2);
  assert.equal(ledger.calls.some(call => call.pathname.includes("not-a-uuid")), false);
});

test("a write failure does not throw and stays bounded", async () => {
  const ledger = createLedger([
    row(uuid(1), "2026-10-22T12:00:00.000Z", "running"),
    row(uuid(2), "2026-12-17T04:29:00.000Z", "completed")
  ], { fail: "DELETE" });
  const result = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 10, maxBatches: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "retention-failed");
  assert.equal(result.abandoned, 1);
  assert.equal(result.deleted, 0);
  assert.equal(ledger.calls.filter(call => call.method === "DELETE").length, 1);
});

test("authenticated cron is the only caller and maintenance cannot skip the tick", () => {
  assert.equal((server.match(/maintainWorkerRuns\(/g) || []).length, 1);
  const cron = server.slice(server.indexOf('url.pathname === "/api/cron/workers"'), server.indexOf('url.pathname === "/api/workers/status"'));
  const auth = cron.indexOf("workerRequestAuthorized");
  const maintain = cron.indexOf("maintainWorkerRuns(");
  const tick = cron.indexOf("await runDurableWorkerTick(");
  const settled = cron.indexOf("await maintenanceTask");
  assert.ok(auth >= 0 && maintain > auth && tick > maintain && settled > tick);
  assert.match(cron, /if \(!workerRequestAuthorized\(req\)\)/);
  assert.match(cron, /enabled: supabaseEnabled/);
  assert.match(cron, /timeoutMs: workerRunMaintenanceTimeoutMs/);
  assert.match(cron, /event: "worker_run_maintenance_incomplete"/);
  assert.match(cron, /event: "worker_run_maintenance_failed"/);
  assert.match(cron, /finally \{/);
  assert.doesNotMatch(cron.slice(cron.indexOf("try {"), tick), /maintainWorkerRuns\(/);
  assert.match(server, /AbortSignal\.timeout\(timeout\)/);
  assert.match(server, /path === "\/worker_runs"/);
  assert.match(server, /path === "\/rpc\/social_cues_claim_worker_jobs"/);
  assert.match(server, /workerLedgerRequestTimeoutMs = 30_000/);
  assert.match(workerSql, /status in \('running', 'completed', 'partial', 'failed'\)/);
  assert.doesNotMatch(workerSql, /'abandoned'/);
});

test("stuck-run reads use the partial-index predicate, a bounded limit, and one retry", async () => {
  const ledger = createLedger([
    row(uuid(2), "2026-12-17T04:00:00.000Z", "running")
  ], { failRead: { times: 1, name: "TimeoutError", message: "Supabase 504: upstream request timeout" } });
  const result = await maintainWorkerRuns({ request: ledger.request, now: outsideWindow, batchSize: 10, maxBatches: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.abandoned, 1);
  assert.equal(result.deleted, 0);
  assert.equal(result.retentionDue, false);
  const stuckReads = ledger.calls.filter(call => call.method === "GET" && call.pathname.includes("status=eq.running"));
  assert.equal(stuckReads.length, 2);
  assert.match(stuckReads[0].pathname, /status=eq\.running/);
  assert.match(stuckReads[0].pathname, /started_at=lt\./);
  assert.match(stuckReads[0].pathname, /order=started_at\.asc/);
  assert.match(stuckReads[0].pathname, /limit=10/);
  assert.equal(ledger.calls.filter(call => call.method === "GET" && !call.pathname.includes("status=eq.running")).length, 0);
  const limit = Number(new URL(stuckReads[0].pathname, "http://ledger.local").searchParams.get("limit"));
  assert.ok(limit <= workerRunStuckBatchSize);
});

test("a non-retryable stuck-run failure is logged as a result and is not retried", async () => {
  const ledger = createLedger([
    row(uuid(2), "2026-10-01T00:00:00.000Z", "running")
  ], { failRead: { times: 4, name: "Error", message: "Supabase 400: rejected filter" } });
  const result = await maintainWorkerRuns({ request: ledger.request, now: outsideWindow, batchSize: 10 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "abandon-failed");
  assert.match(result.detail, /Supabase 400/);
  assert.equal(result.abandoned, 0);
  assert.equal(result.deleted, 0);
  assert.equal(ledger.calls.filter(call => call.method === "GET").length, 1);
  assert.equal(ledger.calls.some(call => call.method === "PATCH" || call.method === "DELETE"), false);
});

test("retention deletes one bounded batch outside the old hour window and stays non-fatal", async () => {
  const rows = [row(uuid(1), "2026-12-17T17:09:00.000Z", "completed")];
  for (let index = 2; index <= 401; index += 1) {
    rows.push(row(uuid(index), `2026-10-01T00:${String(index % 60).padStart(2, "0")}:00.000Z`, "completed"));
  }
  const ledger = createLedger(rows);
  const due = await maintainWorkerRuns({ request: ledger.request, now: outsideOldHourButDue, batchSize: 300 });
  assert.equal(due.retentionDue, true);
  assert.equal(due.deleted, 300);
  assert.equal(due.batches, 1);
  assert.equal(ledger.calls.filter(call => call.method === "DELETE").length, 1);
  const deleted = ledger.calls.find(call => call.method === "DELETE");
  const count = deleted.pathname.slice(deleted.pathname.indexOf("(") + 1, -1).split(",").filter(Boolean).length;
  assert.equal(count, 300);
  assert.ok(ledger.table.some(item => item.id === uuid(1)));
  assert.equal(ledger.table.length, 101);

  const skippedClock = new Date("2026-12-17T17:11:00.000Z");
  const before = ledger.calls.length;
  const skipped = await maintainWorkerRuns({ request: ledger.request, now: skippedClock, batchSize: 300 });
  assert.equal(skipped.retentionDue, false);
  assert.equal(skipped.deleted, 0);
  assert.equal(skipped.reason, "retention-not-due");
  const added = ledger.calls.slice(before);
  assert.equal(added.some(call => call.method === "DELETE"), false);
  assert.equal(added.some(call => call.method === "GET" && !call.pathname.includes("status=eq.running")), false);

  const failing = createLedger([
    row(uuid(1), "2026-12-17T17:09:00.000Z", "completed"),
    row(uuid(2), "2026-10-02T00:00:00.000Z", "completed")
  ], { fail: "DELETE" });
  const failed = await maintainWorkerRuns({ request: failing.request, now: outsideOldHourButDue, batchSize: 200 });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "retention-failed");
  assert.equal(failed.deleted, 0);
  assert.equal(failing.table.length, 2);
  assert.equal(failing.calls.filter(call => call.method === "DELETE").length, 1);
});

test("a stuck-run failure does not throw or skip a due retention batch", async () => {
  const ledger = createLedger([
    row(uuid(1), "2026-12-17T04:29:00.000Z", "completed"),
    row(uuid(2), "2026-10-01T00:00:00.000Z", "completed")
  ], { failRead: { times: 1, name: "Error", message: "Supabase 500: canceling statement due to statement timeout" } });
  const result = await maintainWorkerRuns({ request: ledger.request, now: insideWindow, batchSize: 10, readAttempts: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "abandon-failed");
  assert.equal(result.deleted, 1);
  assert.equal(ledger.table.some(item => item.id === uuid(1)), true);
  assert.equal(ledger.table.some(item => item.id === uuid(2)), false);
});

test("migration indexes match the stuck-run and retention predicates", () => {
  const executable = maintenanceSql
    .split("\n")
    .filter(line => !line.trim().startsWith("--"))
    .join("\n");
  assert.match(executable, /create index if not exists worker_runs_running_started_idx\s+on public\.worker_runs \(started_at\)\s+where status = 'running'/i);
  assert.match(executable, /create index if not exists worker_runs_started_idx\s+on public\.worker_runs \(started_at desc\)/i);
  assert.doesNotMatch(executable, /concurrently/i);
  assert.match(maintenanceSql, /create index concurrently if not exists worker_runs_running_started_idx/i);
  assert.match(maintenanceSql, /create index concurrently if not exists worker_runs_started_idx/i);
  assert.match(maintenanceSql, /cannot run inside a transaction/i);
  assert.match(workerSql, /create index if not exists worker_runs_running_started_idx/);
  assert.match(workerSql, /where status = 'running'/);
  const stuck = workerRunStuckQuery({ abandonBefore: "2026-12-17T04:00:00.000Z", limit: 50 });
  assert.match(stuck, /\/worker_runs\?/);
  assert.match(stuck, /status=eq\.running/);
  assert.match(stuck, /started_at=lt\.2026-12-17T04%3A00%3A00\.000Z/);
  assert.match(stuck, /order=started_at\.asc/);
  assert.match(stuck, /limit=50$/);
  const expired = workerRunExpiredQuery({ retainBefore: "2026-11-17T04:00:00.000Z", limit: 300 });
  assert.match(expired, /started_at=lt\.2026-11-17T04%3A00%3A00\.000Z/);
  assert.match(expired, /order=started_at\.asc/);
  assert.match(expired, /limit=300$/);
  assert.doesNotMatch(expired, /status=/);
});
