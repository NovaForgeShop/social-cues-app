// worker_runs retention and stale-run repair. Local synthetic ledger only.
// Run from the repository root: node --test worker-run-maintenance.contract.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  isWorkerRunRetentionWindow,
  maintainWorkerRuns,
  workerRunAbandonedError,
  workerRunAbandonAfterMinutes,
  workerRunRetentionDays,
  workerRunRetentionUtcHour
} from "./worker-run-maintenance.mjs";

const server = readFileSync(new URL("./server.mjs", import.meta.url), "utf8");
const workerSql = readFileSync(new URL("./SUPABASE-DURABLE-WORKERS.sql", import.meta.url), "utf8");

function uuid(n) {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function createLedger(rows, hooks = {}) {
  const calls = [];
  const table = rows.map(row => ({ ...row }));
  async function request(pathname, options = {}) {
    calls.push({ pathname, method: options.method || "GET", body: options.body || "" });
    if (hooks.fail === (options.method || "GET")) throw new Error("synthetic ledger failure");
    const method = options.method || "GET";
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
const outsideWindow = new Date("2026-12-17T05:00:00.000Z");

function row(id, startedAt, status = "completed", extra = {}) {
  return { id, started_at: startedAt, status, metadata: { discovery: "synthetic" }, ...extra };
}

test("retention window is one UTC hour and the abandon timeout outlasts the function limit", () => {
  assert.equal(workerRunRetentionDays, 30);
  assert.equal(workerRunAbandonAfterMinutes, 15);
  assert.equal(workerRunRetentionUtcHour, 4);
  assert.equal(isWorkerRunRetentionWindow(new Date("2026-12-17T03:59:00.000Z")), false);
  assert.equal(isWorkerRunRetentionWindow(new Date("2026-12-17T04:00:00.000Z")), true);
  assert.equal(isWorkerRunRetentionWindow(new Date("2026-12-17T04:59:00.000Z")), true);
  assert.equal(isWorkerRunRetentionWindow(new Date("2026-12-17T05:00:00.000Z")), false);
  assert.ok(workerRunAbandonAfterMinutes * 60 > 300);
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
    now: insideWindow,
    request: async pathname => {
      calls.push(pathname);
      return null;
    }
  });
  assert.equal(result.ready, false);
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

test("authenticated cron is the only caller and it stays behind the worker secret", () => {
  assert.equal((server.match(/maintainWorkerRuns\(/g) || []).length, 1);
  const cron = server.slice(server.indexOf('url.pathname === "/api/cron/workers"'), server.indexOf('url.pathname === "/api/workers/status"'));
  const auth = cron.indexOf("workerRequestAuthorized");
  const maintain = cron.indexOf("maintainWorkerRuns(");
  const tick = cron.indexOf("runDurableWorkerTick(");
  assert.ok(auth >= 0 && maintain > auth && tick > maintain);
  assert.match(cron, /if \(!workerRequestAuthorized\(req\)\)/);
  assert.match(cron, /enabled: supabaseEnabled/);
  assert.match(workerSql, /status in \('running', 'completed', 'partial', 'failed'\)/);
  assert.doesNotMatch(workerSql, /'abandoned'/);
});
