// Audience Cue Engine contract: Signal Score, sanitized digest, sparse $0 gate,
// evidence-hash cache, spend caps, and POST /api/model tamper protection.
// Covers local mode and hosted mode (VERCEL=1, AUTH_PROVIDER=supabase).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildAudienceVoiceDigest,
  computeEvidenceHash,
  computeSignalScore,
  liveTimestampedMetrics,
  sanitizeAudienceText,
  sevenDayEvents
} from "./audience-cue-engine.mjs";

const SESSION_SECRET = "audience-cue-engine-session-secret";
const ENCRYPTION_KEY = "audience-cue-engine-encryption-key";
const CONTRACT_API_KEY = "audience-cue-hosted-key";
const OPENAI_KEY = "sk-audience-cue-test-key-do-not-leak";
const OWNER_EMAIL_HOSTED = "barton.cory.m+audience-cue-hosted@gmail.com";

function availablePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const selected = typeof address === "object" && address ? address.port : 0;
      probe.close(error => error ? reject(error) : resolve(selected));
    });
  });
}

function hermeticEnv(overrides) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:META|FACEBOOK|INSTAGRAM|THREADS|X_|TWITTER|TIKTOK|PINTEREST|CANVA|SHOPIFY|ETSY|LINKEDIN|PATREON|TWITCH|GOOGLE|YOUTUBE|DISCORD|MANYCHAT|ELEVENLABS|REDDIT|OPENAI|STRIPE|SUPABASE|SENTRY|VERCEL|VAPID|RESEND)_/i.test(name)
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR"].includes(name)) {
      delete env[name];
    }
  }
  return { ...env, ...overrides };
}

async function stopChild(child) {
  if (!child || (child.exitCode !== null || child.signalCode !== null)) return;
  const closed = new Promise(resolve => child.once("close", resolve));
  if (child.connected) child.send({ type: "social-cues-local-shutdown" });
  else child.kill();
  await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 4000))]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2000))]);
  }
}

async function waitForServer(base, child, output) {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited before startup\n${output()}`);
    try {
      const health = await fetch(`${base}/health`);
      if (health.ok) return;
    } catch {
      // still starting
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start\n${output()}`);
}

function json(res, status, body = null) {
  const value = body === null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(value)
  });
  res.end(value);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return null;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function startOpenaiMock() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const call = { method: req.method, url: req.url, body: raw, authorization: req.headers.authorization || "", status: 0 };
    calls.push(call);
    if (req.method === "POST" && String(req.url || "").includes("/v1/responses")) {
      if (Number(process.env.OPENAI_CUE_MOCK_DELAY_MS || 0) > 0) {
        await new Promise(resolve => setTimeout(resolve, Number(process.env.OPENAI_CUE_MOCK_DELAY_MS)));
      }
      const failEvery = Number(process.env.OPENAI_CUE_MOCK_FAIL_EVERY || 0);
      if (failEvery > 0 && calls.length % failEvery === 0) {
        call.status = 502;
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "synthetic openai failure" } }));
        return;
      }
      call.status = 200;
      const parsed = JSON.parse(raw || "{}");
      const brief = {
        headline: "Mock cue brief",
        summary: "Grounded in the sanitized audience digest.",
        audienceMood: "Curious",
        evidenceStatus: "mixed",
        confidence: "medium",
        strongestSignals: [{ signal: "Audience asked about pricing", evidence: "Sanitized digest included a price question." }],
        risks: ["Keep claims tied to supplied evidence."],
        nextMoves: [{
          action: "Draft a pricing follow-up",
          reason: "Audience asked about price.",
          measure: "Replies after 24 hours",
          actionType: "compose_post",
          ctaLabel: "Draft this post",
          prefill: { text: "You asked about price. Here is the clear answer.", keyword: "price", platform: "instagram" }
        }]
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: `resp_${calls.length}`,
        model: parsed.model || "gpt-4.1-mini",
        output_text: JSON.stringify(brief),
        usage: { input_tokens: 800, output_tokens: 220, total_tokens: 1020 }
      }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "unexpected openai path" } }));
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        calls,
        base: `http://127.0.0.1:${address.port}`,
        close: () => new Promise(done => server.close(done))
      });
    });
  });
}

async function startApp({ dataDir, openaiBase, extraEnv = {} }) {
  const port = await availablePort();
  const guardPath = path.join(dataDir, `external-request-guard-${port}.mjs`);
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    throw new Error("External HTTP request blocked");
  }
  return originalFetch(input, init);
};
`);
  const output = { text: "" };
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: extraEnv.AUTH_PROVIDER || "alpha-local",
      SUPABASE_ENABLED: extraEnv.SUPABASE_ENABLED || "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: extraEnv.PUBLIC_APP_URL || "http://127.0.0.1:9",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      OPENAI_API_KEY: extraEnv.OPENAI_API_KEY ?? OPENAI_KEY,
      OPENAI_API_BASE_URL: openaiBase,
      OPENAI_MODEL: "gpt-4.1-mini",
      OPENAI_CUE_FAST_MODEL: "gpt-4.1-mini",
      OPENAI_CUE_DEEP_MODEL: "gpt-4.1-mini",
      ...extraEnv
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const base = `http://127.0.0.1:${port}`;
  await waitForServer(base, child, () => output.text);
  return { base, child, output };
}

async function signupLocal(base, email) {
  const response = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Cue Engine Owner",
      email,
      password: "audience-cue-engine-password-1",
      workspaceName: "Cue Engine Workspace"
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

function liveMetricsFixture() {
  const observedAt = new Date().toISOString();
  return [
    { label: "Instagram reach", value: "1200", kind: "live", source: "Instagram Insights", signal: "Live reach", observedAt },
    { label: "Instagram replies", value: "18", kind: "live", source: "Instagram comments", signal: "Live replies", observedAt },
    { label: "Manual follower guess", value: "9999", kind: "manual", source: "typed", observedAt },
    { label: "Computed capability", value: "4/7", kind: "computed", source: "Social Cues", observedAt },
    { label: "Placeholder score", value: "0", kind: "placeholder", source: "seed", observedAt }
  ];
}

function responseEventsFixture() {
  const observedAt = new Date().toISOString();
  return [
    { id: "evt-1", provider: "instagram", providerEventId: "c1", status: "needs_reply", body: "How much does the starter plan cost? Email me at buyer@example.com", observedAt },
    { id: "evt-2", provider: "instagram", providerEventId: "c2", status: "unread", body: "How much does the starter plan cost? Call 415-555-0199", observedAt },
    { id: "evt-3", provider: "instagram", providerEventId: "c3", status: "replied", body: "Love the launch guide https://example.com/guide", observedAt },
    { id: "evt-4", provider: "instagram", providerEventId: "c1", status: "needs_reply", body: "How much does the starter plan cost? Email me at buyer@example.com", observedAt }
  ];
}

async function patchLocalWorkspace(dataDir, workspaceId, patch) {
  const file = path.join(dataDir, "model.json");
  const document = JSON.parse(await readFile(file, "utf8"));
  document.workspaces[workspaceId].content = {
    ...document.workspaces[workspaceId].content,
    ...patch
  };
  await writeFile(file, `${JSON.stringify(document)}\n`);
}

function tableRows(state, table) {
  if (!state.tables.has(table)) state.tables.set(table, []);
  return state.tables.get(table);
}

function filterMatches(row, field, expression) {
  const value = row?.[field];
  if (expression.startsWith("eq.")) return String(value ?? "") === expression.slice(3);
  if (expression.startsWith("gte.")) return String(value ?? "") >= expression.slice(4);
  if (expression.startsWith("in.(") && expression.endsWith(")")) {
    const accepted = expression.slice(4, -1).split(",").map(item => item.replace(/^"|"$/g, ""));
    return accepted.includes(String(value ?? ""));
  }
  return true;
}

function filteredRows(rows, url) {
  const controls = new Set(["select", "order", "limit", "offset", "on_conflict"]);
  return rows.filter(row => {
    for (const [field, expression] of url.searchParams.entries()) {
      if (controls.has(field) || field === "or") continue;
      if (!filterMatches(row, field, expression)) return false;
    }
    return true;
  }).slice(0, Math.max(0, Number(url.searchParams.get("limit") || rows.length)));
}

function upsertRows(state, table, input, url) {
  const rows = tableRows(state, table);
  const incoming = Array.isArray(input) ? input : [input];
  const conflict = (url.searchParams.get("on_conflict") || (table === "app_state" || table === "workspace_models" ? (table === "app_state" ? "id" : "workspace_id") : "id"))
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  const saved = [];
  for (const value of incoming.filter(Boolean)) {
    const next = { ...value, id: value.id || crypto.randomUUID() };
    const index = conflict.length
      ? rows.findIndex(row => conflict.every(key => String(row?.[key] ?? "") === String(next?.[key] ?? "")))
      : -1;
    if (index >= 0) {
      rows[index] = { ...rows[index], ...next };
      saved.push(rows[index]);
    } else {
      rows.push(next);
      saved.push(next);
    }
  }
  return saved;
}

function createMockSupabase() {
  const state = {
    authUsers: new Map(),
    accessTokens: new Map(),
    tables: new Map()
  };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.headers.apikey !== CONTRACT_API_KEY) return json(res, 401, { message: "Contract API key required." });
      if (url.pathname === "/auth/v1/signup" && req.method === "POST") {
        const body = await readJsonBody(req);
        const email = String(body?.email || "").trim().toLowerCase();
        const user = {
          id: crypto.randomUUID(),
          email,
          password: String(body?.password || ""),
          name: String(body?.data?.name || "Hosted tester"),
          confirmedAt: new Date().toISOString(),
          accessToken: `hosted-access-${crypto.randomBytes(18).toString("base64url")}`,
          refreshToken: `hosted-refresh-${crypto.randomBytes(18).toString("base64url")}`
        };
        state.authUsers.set(email, user);
        state.accessTokens.set(user.accessToken, user.id);
        return json(res, 200, {
          access_token: user.accessToken,
          refresh_token: user.refreshToken,
          expires_in: 3600,
          token_type: "bearer",
          user: {
            id: user.id,
            email: user.email,
            email_confirmed_at: user.confirmedAt,
            confirmed_at: user.confirmedAt,
            user_metadata: { name: user.name }
          }
        });
      }
      if (url.pathname === "/auth/v1/token" && req.method === "POST") {
        const body = await readJsonBody(req);
        const user = state.authUsers.get(String(body?.email || "").trim().toLowerCase());
        if (!user || user.password !== String(body?.password || "")) return json(res, 400, { message: "Invalid login credentials." });
        return json(res, 200, {
          access_token: user.accessToken,
          refresh_token: user.refreshToken,
          expires_in: 3600,
          token_type: "bearer",
          user: {
            id: user.id,
            email: user.email,
            email_confirmed_at: user.confirmedAt,
            confirmed_at: user.confirmedAt,
            user_metadata: { name: user.name }
          }
        });
      }
      if (url.pathname === "/auth/v1/user" && req.method === "GET") {
        const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
        const userId = state.accessTokens.get(token);
        const user = [...state.authUsers.values()].find(item => item.id === userId);
        if (!user) return json(res, 401, { message: "Invalid session." });
        return json(res, 200, {
          id: user.id,
          email: user.email,
          email_confirmed_at: user.confirmedAt,
          confirmed_at: user.confirmedAt,
          user_metadata: { name: user.name }
        });
      }
      if (url.pathname === "/rest/v1/rpc/social_cues_claim_auth_rate_limit" && req.method === "POST") {
        await readJsonBody(req);
        return json(res, 200, [{ allowed: true, remaining: 20, retry_after_seconds: 0 }]);
      }
      if (url.pathname === "/rest/v1/rpc/social_cues_claim_openai_allowance" && req.method === "POST") {
        await readJsonBody(req);
        return json(res, 200, [{ allowed: true, daily_used: 1, monthly_used: 1, monthly_tokens: 0, ledger_id: crypto.randomUUID() }]);
      }
      if (url.pathname.startsWith("/rest/v1/")) {
        const table = url.pathname.slice("/rest/v1/".length).split("/")[0];
        const rows = tableRows(state, table);
        if (req.method === "GET") return json(res, 200, filteredRows(rows, url));
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const prefer = String(req.headers.prefer || "");
          if (prefer.includes("resolution=ignore-duplicates")) {
            const incoming = Array.isArray(body) ? body : [body];
            const saved = [];
            for (const value of incoming.filter(Boolean)) {
              const id = value.id || value.workspace_id;
              const exists = rows.some(row => String(row.id || row.workspace_id || "") === String(id || ""));
              if (!exists) {
                rows.push({ ...value, id: value.id || crypto.randomUUID() });
                saved.push(rows[rows.length - 1]);
              }
            }
            return json(res, 201, saved);
          }
          const saved = upsertRows(state, table, body, url);
          return json(res, 201, saved);
        }
        if (req.method === "PATCH") {
          const body = await readJsonBody(req);
          const matches = new Set(filteredRows(rows, url));
          const updated = [];
          rows.forEach((row, index) => {
            if (!matches.has(row)) return;
            rows[index] = { ...row, ...body };
            updated.push(rows[index]);
          });
          return json(res, 200, updated);
        }
        if (req.method === "DELETE") {
          const matches = new Set(filteredRows(rows, url));
          state.tables.set(table, rows.filter(row => !matches.has(row)));
          return json(res, 204);
        }
      }
      return json(res, 404, { message: "Mock route not implemented." });
    } catch (error) {
      return json(res, 500, { message: String(error?.message || "mock failure") });
    }
  });
  return { server, state };
}

test("cue engine sanitizes PII and scores only live timestamped metrics", () => {
  const dirty = "Email buyer@example.com or jane [at] example.com or jane(at)example dot com, call 415-555-0199 or +44 20 7946 0958, see https://secret.example/token and example.com/deal, keys sk-abc123456789 ghp_abc123456789 github_pat_abc123456789 AKIAIOSFODNN7EXAMPLE xoxb-abc-123 AIzaSyA-abcdefghijklmnopqrstuv";
  const clean = sanitizeAudienceText(dirty, { maxLength: 500 });
  assert.equal(clean.includes("buyer@example.com"), false);
  assert.equal(clean.includes("jane [at] example.com"), false);
  assert.equal(clean.includes("jane(at)example dot com"), false);
  assert.equal(clean.includes("415-555-0199"), false);
  assert.equal(clean.includes("+44 20 7946 0958"), false);
  assert.equal(clean.includes("https://secret.example/token"), false);
  assert.equal(clean.includes("example.com/deal"), false);
  assert.equal(clean.includes("sk-abc123456789"), false);
  assert.equal(clean.includes("ghp_abc123456789"), false);
  assert.equal(clean.includes("github_pat_abc123456789"), false);
  assert.equal(clean.includes("AKIAIOSFODNN7EXAMPLE"), false);
  assert.equal(clean.includes("xoxb-abc-123"), false);
  assert.equal(clean.includes("AIzaSyA-abcdefghijklmnopqrstuv"), false);
  assert.match(clean, /\[email\]/);
  assert.match(clean, /\[phone\]/);
  assert.match(clean, /\[link\]/);
  assert.match(clean, /\[token\]/);

  const metrics = liveMetricsFixture();
  assert.equal(liveTimestampedMetrics(metrics).length, 2);
  const inflated = computeSignalScore({
    accounts: [{ platform: "instagram", status: "connected" }],
    metrics,
    events: responseEventsFixture()
  });
  const liveOnly = computeSignalScore({
    accounts: [{ platform: "instagram", status: "connected" }],
    metrics: liveTimestampedMetrics(metrics),
    events: responseEventsFixture()
  });
  assert.equal(inflated.pillars.metrics.count, 2);
  assert.equal(inflated.score, liveOnly.score);
  assert.ok(inflated.score >= 0 && inflated.score <= 100);
  assert.equal(Object.keys(inflated.pillars).join(","), "platforms,metrics,responses,responsiveness");

  const digest = buildAudienceVoiceDigest(responseEventsFixture());
  assert.equal(digest.eventCount, 3);
  assert.ok(digest.repeatedTerms.some(item => item.term === "starter" || item.term === "plan" || item.term === "cost"));
  assert.ok(digest.audienceQuestions.some(item => item.includes("How much")));
  assert.equal(JSON.stringify(digest).includes("buyer@example.com"), false);
  assert.equal(digest.replyNeeded >= 1, true);

  const empty = computeSignalScore({ accounts: [], metrics: [], events: [] });
  assert.equal(empty.score, 0);
  assert.equal(empty.pillars.responsiveness.score, 0);

  const unnamedMetric = computeSignalScore({
    accounts: [{ platform: "instagram", status: "connected" }, { platform: "tiktok", status: "connected" }],
    metrics: [{ label: "Reach", value: "10", kind: "live", source: "Provider insights", observedAt: new Date().toISOString() }],
    events: []
  });
  assert.equal(unnamedMetric.pillars.platforms.count, 0);

  const disconnected = computeSignalScore({
    accounts: [],
    metrics: [],
    events: [{ provider: "instagram", status: "unread", body: "hello there", observedAt: new Date().toISOString() }]
  });
  assert.equal(disconnected.pillars.platforms.count, 0);

  assert.equal(sevenDayEvents([{ body: "no timestamp", provider: "instagram" }]).length, 0);
  assert.equal(sevenDayEvents([{ body: "bad timestamp", provider: "instagram", observedAt: "not-a-date" }]).length, 0);

  const hashA = computeEvidenceHash({
    profile: { business: "A" },
    liveMetrics: liveTimestampedMetrics(metrics),
    digest: { ...digest, snippets: ["first comment"] }
  });
  const hashB = computeEvidenceHash({
    profile: { business: "A" },
    liveMetrics: liveTimestampedMetrics(metrics),
    digest: { ...digest, snippets: ["changed comment"] }
  });
  assert.notEqual(hashA, hashB);
});

test("local sparse workspace returns a $0 cue brief and Signal Score without OpenAI", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-local-sparse-"));
  const openai = await startOpenaiMock();
  const app = await startApp({ dataDir, openaiBase: openai.base });
  try {
    const session = await signupLocal(app.base, `barton.cory.m+cue-sparse-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    const score = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const scoreBody = await score.json();
    assert.equal(score.status, 200, JSON.stringify(scoreBody) + app.output.text);
    assert.equal(typeof scoreBody.signalScore, "number");
    assert.ok(scoreBody.signal.pillars.platforms);
    assert.equal(scoreBody.signal.pillars.metrics.count, 0);
    assert.equal(scoreBody.signalScore, 0);
    assert.equal(scoreBody.brief?.usageRecordId, undefined);

    const brief = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: "{}" });
    const briefBody = await brief.json();
    assert.equal(brief.status, 200, JSON.stringify(briefBody) + app.output.text);
    assert.equal(briefBody.brief.model, "social-cues-cue-engine-v2");
    assert.equal(briefBody.brief.aiSkippedReason, "sparse_evidence");

    const forced = await fetch(`${app.base}/api/intelligence/brief`, {
      method: "POST",
      headers,
      body: JSON.stringify({ forceAi: true, paidForce: true, forceRefresh: true })
    });
    const forcedBody = await forced.json();
    assert.equal(forced.status, 200, JSON.stringify(forcedBody) + app.output.text);
    assert.equal(forcedBody.brief.aiSkippedReason, "sparse_evidence");
    assert.equal(openai.calls.length, 0);
    assert.equal(briefBody.brief.estimatedCostMicroUsd, 0);
    assert.equal(openai.calls.length, 0);
    assert.equal(briefBody.brief.nextMoves[0].actionType.length > 0, true);
    assert.equal(briefBody.brief.nextMoves[0].ctaLabel.length > 0, true);
    assert.equal(typeof briefBody.brief.nextMoves[0].prefill, "object");
    assert.equal(JSON.stringify(briefBody).includes(OPENAI_KEY), false);
  } finally {
    await stopChild(app.child);
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("local evidence-hash cache skips OpenAI until metrics or responses change", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-local-cache-"));
  const openai = await startOpenaiMock();
  const app = await startApp({ dataDir, openaiBase: openai.base });
  try {
    const session = await signupLocal(app.base, `barton.cory.m+cue-cache-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await patchLocalWorkspace(dataDir, session.workspace.id, {
      analytics: { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() },
      responseEvents: responseEventsFixture(),
      connectedAccounts: [{ id: "acct-ig", platform: "instagram", status: "connected", workspaceId: session.workspace.id, ownerUserId: session.user.id }]
    });

    const first = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const firstBody = await first.json();
    assert.equal(first.status, 200, JSON.stringify(firstBody) + app.output.text);
    assert.equal(openai.calls.length, 1, app.output.text);
    assert.equal(JSON.stringify(openai.calls[0].body).includes("buyer@example.com"), false);
    assert.equal(JSON.stringify(openai.calls[0].body).includes("audienceDigest"), true);
    assert.equal(firstBody.brief.nextMoves[0].actionType, "compose_post");
    assert.equal(firstBody.brief.cached, false);

    const second = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const secondBody = await second.json();
    assert.equal(second.status, 200, JSON.stringify(secondBody) + app.output.text);
    assert.equal(secondBody.cached, true);
    assert.equal(secondBody.brief.cached, true);
    assert.equal(secondBody.brief.estimatedCostMicroUsd, 0);
    assert.equal(openai.calls.length, 1);
    const scoreAfter = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const scoreAfterBody = await scoreAfter.json();
    assert.equal(scoreAfter.status, 200, JSON.stringify(scoreAfterBody) + app.output.text);
    assert.equal(scoreAfterBody.brief?.usageRecordId, undefined);
    assert.equal(JSON.stringify(scoreAfterBody).includes("usageRecordId"), false);

    const changedEvents = responseEventsFixture();
    changedEvents.push({
      id: "evt-5",
      provider: "instagram",
      providerEventId: "c5",
      status: "unread",
      body: "Where is the checkout link?",
      observedAt: new Date().toISOString()
    });
    await patchLocalWorkspace(dataDir, session.workspace.id, { responseEvents: changedEvents });
    const third = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: "{}" });
    const thirdBody = await third.json();
    assert.equal(third.status, 200, JSON.stringify(thirdBody) + app.output.text);
    assert.equal(openai.calls.length, 2);
    assert.equal(thirdBody.brief.cached, false);
  } finally {
    await stopChild(app.child);
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("local spend cap and missing key fall back to the free cue engine", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-local-cap-"));
  const openai = await startOpenaiMock();
  const app = await startApp({
    dataDir,
    openaiBase: openai.base,
    extraEnv: { OPENAI_MONTHLY_COST_LIMIT_MICROUSD: "1" }
  });
  try {
    const session = await signupLocal(app.base, `barton.cory.m+cue-cap-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await patchLocalWorkspace(dataDir, session.workspace.id, {
      analytics: { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() },
      responseEvents: responseEventsFixture()
    });
    const brief = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const body = await brief.json();
    assert.equal(brief.status, 200, JSON.stringify(body) + app.output.text);
    assert.equal(body.brief.fallbackReason, "workspace_monthly_cost_cap");
    assert.equal(body.brief.estimatedCostMicroUsd, 0);
    assert.equal(openai.calls.length, 0);
    assert.equal(typeof body.brief.signalScore, "number");
  } finally {
    await stopChild(app.child);
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("local global daily circuit breaker falls back without calling OpenAI", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-local-global-"));
  const openai = await startOpenaiMock();
  const app = await startApp({
    dataDir,
    openaiBase: openai.base,
    extraEnv: { OPENAI_GLOBAL_DAILY_COST_CAP_MICROUSD: "1" }
  });
  try {
    const session = await signupLocal(app.base, `barton.cory.m+cue-global-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await patchLocalWorkspace(dataDir, session.workspace.id, {
      analytics: { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() },
      responseEvents: responseEventsFixture()
    });
    const brief = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const body = await brief.json();
    assert.equal(brief.status, 200, JSON.stringify(body) + app.output.text);
    assert.equal(body.brief.fallbackReason, "global_daily_cost_cap");
    assert.equal(openai.calls.length, 0);
  } finally {
    await stopChild(app.child);
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("local POST /api/model cannot reset cue spend or forge a cached brief", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-local-tamper-"));
  const openai = await startOpenaiMock();
  const app = await startApp({ dataDir, openaiBase: openai.base });
  try {
    const session = await signupLocal(app.base, `barton.cory.m+cue-tamper-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await patchLocalWorkspace(dataDir, session.workspace.id, {
      analytics: { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() },
      responseEvents: responseEventsFixture()
    });
    const built = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const builtBody = await built.json();
    assert.equal(built.status, 200, JSON.stringify(builtBody) + app.output.text);
    assert.equal(openai.calls.length, 1);

    const loaded = await fetch(`${app.base}/api/model`, { headers });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + app.output.text);
    const persistence = loadedBody.persistence || {};
    const forged = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        operationId: `cue-tamper-${Date.now()}`,
        expectedRevision: persistence.revision,
        kind: "model-save",
        request: {
          ...loadedBody,
          openaiCueSpend: { period: "1999-01", costMicroUsd: 0, requestCount: 0 },
          audienceIntelligence: { headline: "forged", evidenceHash: "00", generatedAt: new Date().toISOString(), model: "forged" },
          openaiUsage: [],
          commentToDmRuntime: { wiped: true },
          xUsage: { posts: 0 }
        }
      })
    });
    const forgedBody = await forged.json();
    assert.equal(forged.status, 200, JSON.stringify(forgedBody) + app.output.text);
    const stored = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
    const content = stored.workspaces[session.workspace.id].content;
    assert.notEqual(content.openaiCueSpend?.period, "1999-01");
    assert.ok((content.openaiCueSpend?.costMicroUsd || 0) > 0);
    assert.notEqual(content.audienceIntelligence?.headline, "forged");
    assert.equal(content.audienceIntelligence?.evidenceHash, builtBody.brief.evidenceHash);
  } finally {
    await stopChild(app.child);
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("hosted cue engine covers signal score, digest, cache, caps, and model tamper protection", async () => {
  const mock = createMockSupabase();
  mock.server.listen(0, "127.0.0.1");
  await once(mock.server, "listening");
  const mockBase = `http://127.0.0.1:${mock.server.address().port}`;
  const openai = await startOpenaiMock();
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-hosted-"));
  const app = await startApp({
    dataDir,
    openaiBase: openai.base,
    extraEnv: {
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      SUPABASE_ENABLED: "true",
      SUPABASE_URL: mockBase,
      SUPABASE_ANON_KEY: CONTRACT_API_KEY,
      SUPABASE_SECRET_KEY: CONTRACT_API_KEY,
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      ACCOUNT_SIGNUP_OWNER_EMAILS: OWNER_EMAIL_HOSTED,
      SOCIAL_CUES_PROMO_CODES: "[]"
    }
  });
  try {
    const originHeaders = { Origin: "https://socialcuesapp.com" };
    const signupResponse = await fetch(`${app.base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "Cue Hosted Owner",
        email: OWNER_EMAIL_HOSTED,
        password: "audience-cue-hosted-password-2026",
        workspaceName: "Cue Hosted Workspace",
        device: { deviceId: "audience-cue-hosted-device" }
      })
    });
    const signupBody = await signupResponse.json();
    assert.equal(signupResponse.status, 200, JSON.stringify(signupBody) + app.output.text);
    const token = signupBody.session?.token || [...mock.state.accessTokens.keys()][0];
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };

    const sparse = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: "{}" });
    const sparseBody = await sparse.json();
    assert.equal(sparse.status, 200, JSON.stringify(sparseBody) + app.output.text);
    assert.equal(sparseBody.brief.aiSkippedReason, "sparse_evidence");
    assert.equal(openai.calls.length, 0);

    const workspaceRow = tableRows(mock.state, "workspace_models")[0];
    assert.ok(workspaceRow?.model, "hosted workspace model missing");
    workspaceRow.model.analytics = { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() };
    workspaceRow.model.connectedAccounts = [{ id: "acct-ig", platform: "instagram", status: "connected" }];
    const workspaceId = workspaceRow.workspace_id;
    const userId = workspaceRow.owner_user_id;
    for (const event of responseEventsFixture()) {
      tableRows(mock.state, "response_events").push({
        id: crypto.randomUUID(),
        workspace_id: workspaceId,
        user_id: userId,
        provider: event.provider,
        platform: event.provider,
        provider_event_id: event.providerEventId,
        status: event.status,
        body_text: event.body,
        observed_at: event.observedAt
      });
    }

    const score = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const scoreBody = await score.json();
    assert.equal(score.status, 200, JSON.stringify(scoreBody) + app.output.text);
    assert.equal(scoreBody.signal.pillars.metrics.count, 2);
    assert.ok(scoreBody.digest.audienceQuestions.length >= 1);
    assert.equal(JSON.stringify(scoreBody).includes("buyer@example.com"), false);

    const first = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const firstBody = await first.json();
    assert.equal(first.status, 200, JSON.stringify(firstBody) + app.output.text);
    assert.equal(openai.calls.length, 1, app.output.text);
    assert.equal(JSON.parse(openai.calls[0].body).input.includes("buyer@example.com"), false);
    assert.equal(firstBody.brief.nextMoves[0].ctaLabel, "Draft this post");
    assert.equal(firstBody.brief.usageRecordId, undefined);
    assert.equal(JSON.stringify(firstBody).includes("usageRecordId"), false);

    const second = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const secondBody = await second.json();
    assert.equal(secondBody.cached, true);
    assert.equal(openai.calls.length, 1);
    const hostedScore = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const hostedScoreBody = await hostedScore.json();
    assert.equal(hostedScoreBody.brief?.usageRecordId, undefined);

    const registry = tableRows(mock.state, "app_state").find(row => row.id === "primary")?.model || {};
    registry.heygenOAuthStates = [{ provider: "heygen", stateHash: "keep-heygen" }];
    registry.opusclipOAuthClient = { clientId: "keep-opusclip" };
    registry.blueskyDpopKeys = { keep: true };
    registry.mastodonOAuthClients = { keep: true };
    registry.woocommerceCredentials = { keep: true };
    registry.commentToDmRuntime = { keep: true };

    const loaded = await fetch(`${app.base}/api/model`, { headers });
    const loadedBody = await loaded.json();
    const forged = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...loadedBody,
        openaiCueSpend: { period: "1999-01", costMicroUsd: 0, requestCount: 0 },
        audienceIntelligence: { headline: "forged-hosted", evidenceHash: "11", generatedAt: new Date().toISOString() },
        openaiUsage: [],
        heygenOAuthStates: [{ stateHash: "forged" }],
        opusclipOAuthClient: { clientId: "forged" },
        blueskyDpopKeys: { forged: true },
        commentToDmRuntime: { wiped: true },
        xUsage: { posts: 0 }
      })
    });
    assert.equal(forged.status, 200, await forged.text() + app.output.text);
    const after = tableRows(mock.state, "workspace_models")[0].model;
    assert.notEqual(after.openaiCueSpend?.period, "1999-01");
    assert.notEqual(after.audienceIntelligence?.headline, "forged-hosted");
    const afterRegistry = tableRows(mock.state, "app_state").find(row => row.id === "primary")?.model || {};
    assert.equal(afterRegistry.heygenOAuthStates?.[0]?.stateHash, "keep-heygen");
    assert.equal(JSON.stringify(afterRegistry).includes("forged"), false);

    workspaceRow.model = tableRows(mock.state, "workspace_models")[0].model;
    const cappedApp = app;
    void cappedApp;
  } finally {
    await stopChild(app.child);
    mock.server.close();
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("hosted workspace and global monthly caps fall back after the ledger is exhausted", async () => {
  const mock = createMockSupabase();
  mock.server.listen(0, "127.0.0.1");
  await once(mock.server, "listening");
  const mockBase = `http://127.0.0.1:${mock.server.address().port}`;
  const openai = await startOpenaiMock();
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-hosted-cap-"));
  const app = await startApp({
    dataDir,
    openaiBase: openai.base,
    extraEnv: {
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      SUPABASE_ENABLED: "true",
      SUPABASE_URL: mockBase,
      SUPABASE_ANON_KEY: CONTRACT_API_KEY,
      SUPABASE_SECRET_KEY: CONTRACT_API_KEY,
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+audience-cue-hosted-cap@gmail.com",
      SOCIAL_CUES_PROMO_CODES: "[]",
      OPENAI_MONTHLY_COST_LIMIT_MICROUSD: "1",
      OPENAI_GLOBAL_MONTHLY_COST_CAP_MICROUSD: "1"
    }
  });
  try {
    const originHeaders = { Origin: "https://socialcuesapp.com" };
    const signupResponse = await fetch(`${app.base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "Cue Hosted Cap",
        email: "barton.cory.m+audience-cue-hosted-cap@gmail.com",
        password: "audience-cue-hosted-password-2026",
        workspaceName: "Cue Hosted Cap",
        device: { deviceId: "audience-cue-hosted-cap-device" }
      })
    });
    const signupBody = await signupResponse.json();
    assert.equal(signupResponse.status, 200, JSON.stringify(signupBody) + app.output.text);
    const token = signupBody.session?.token || [...mock.state.accessTokens.keys()][0];
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };
    const workspaceRow = tableRows(mock.state, "workspace_models")[0];
    workspaceRow.model.analytics = { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() };
    const brief = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) });
    const body = await brief.json();
    assert.equal(brief.status, 200, JSON.stringify(body) + app.output.text);
    assert.ok(["workspace_monthly_cost_cap", "global_monthly_cost_cap"].includes(body.brief.fallbackReason), JSON.stringify(body.brief));
    assert.equal(openai.calls.length, 0);
  } finally {
    await stopChild(app.child);
    mock.server.close();
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("local POST /api/model cannot forge analytics.metrics to inflate Signal Score or unlock OpenAI", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-local-analytics-"));
  const openai = await startOpenaiMock();
  const app = await startApp({ dataDir, openaiBase: openai.base });
  try {
    const session = await signupLocal(app.base, `barton.cory.m+cue-analytics-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    const loaded = await fetch(`${app.base}/api/model`, { headers });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + app.output.text);
    const forged = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        operationId: `cue-analytics-${Date.now()}`,
        expectedRevision: loadedBody.persistence?.revision,
        kind: "model-save",
        request: {
          ...loadedBody,
          analytics: { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() }
        }
      })
    });
    assert.equal(forged.status, 200, await forged.text() + app.output.text);
    const score = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const scoreBody = await score.json();
    assert.equal(score.status, 200, JSON.stringify(scoreBody) + app.output.text);
    assert.equal(scoreBody.signal.pillars.metrics.count, 0);
    assert.equal(scoreBody.signalScore, 0);
    const brief = await fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceAi: true }) });
    const briefBody = await brief.json();
    assert.equal(briefBody.brief.aiSkippedReason, "sparse_evidence");
    assert.equal(openai.calls.length, 0);
  } finally {
    await stopChild(app.child);
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("local parallel cue briefs reserve spend atomically and never exceed a tight workspace cap", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cue-local-race-"));
  const openai = await startOpenaiMock();
  process.env.OPENAI_CUE_MOCK_DELAY_MS = "80";
  const app = await startApp({
    dataDir,
    openaiBase: openai.base,
    extraEnv: { OPENAI_MONTHLY_COST_LIMIT_MICROUSD: "3000" }
  });
  try {
    const session = await signupLocal(app.base, `barton.cory.m+cue-race-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await patchLocalWorkspace(dataDir, session.workspace.id, {
      analytics: { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() },
      responseEvents: responseEventsFixture(),
      connectedAccounts: [{ id: "acct-ig", platform: "instagram", status: "connected", workspaceId: session.workspace.id, ownerUserId: session.user.id }]
    });
    const responses = await Promise.all(Array.from({ length: 10 }, () =>
      fetch(`${app.base}/api/intelligence/brief`, { method: "POST", headers, body: JSON.stringify({ forceRefresh: true }) }).then(async response => ({
        status: response.status,
        body: await response.json()
      }))
    ));
    assert.equal(responses.every(item => item.status === 200), true, JSON.stringify(responses.map(item => ({ status: item.status, error: item.body?.error, reason: item.body?.brief?.fallbackReason, cached: item.body?.brief?.cached }))));
    const actualCost = 800 * 400000 / 1_000_000 + 220 * 1600000 / 1_000_000;
    assert.ok(openai.calls.length >= 1, app.output.text);
    assert.ok(openai.calls.length * actualCost <= 3000, `OpenAI calls ${openai.calls.length} exceeded cap`);
    const stored = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
    const spend = stored.workspaces[session.workspace.id].content.openaiCueSpend || {};
    assert.equal(spend.requestCount, openai.calls.length);
    assert.equal(spend.costMicroUsd, openai.calls.length * actualCost);
    assert.ok(spend.costMicroUsd <= 3000);
  } finally {
    delete process.env.OPENAI_CUE_MOCK_DELAY_MS;
    await stopChild(app.child);
    await openai.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("hosted multi-instance CAS never loses cue spend or resets the workspace ledger", async () => {
  const mock = createMockSupabase();
  mock.server.listen(0, "127.0.0.1");
  await once(mock.server, "listening");
  const mockBase = `http://127.0.0.1:${mock.server.address().port}`;
  const openai = await startOpenaiMock();
  process.env.OPENAI_CUE_MOCK_DELAY_MS = "60";
  process.env.OPENAI_CUE_MOCK_FAIL_EVERY = "4";
  const apps = [];
  const dataDirs = [];
  try {
    for (let index = 0; index < 4; index += 1) {
      const dataDir = await mkdtemp(path.join(tmpdir(), `cue-hosted-cas-${index}-`));
      dataDirs.push(dataDir);
      apps.push(await startApp({
        dataDir,
        openaiBase: openai.base,
        extraEnv: {
          VERCEL: "1",
          AUTH_PROVIDER: "supabase",
          SUPABASE_ENABLED: "true",
          SUPABASE_URL: mockBase,
          SUPABASE_ANON_KEY: CONTRACT_API_KEY,
          SUPABASE_SECRET_KEY: CONTRACT_API_KEY,
          PUBLIC_APP_URL: "https://socialcuesapp.com",
          ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+audience-cue-hosted-cas@gmail.com",
          SOCIAL_CUES_PROMO_CODES: "[]",
          OPENAI_MONTHLY_COST_LIMIT_MICROUSD: "10000"
        }
      }));
    }
    const originHeaders = { Origin: "https://socialcuesapp.com" };
    const signupResponse = await fetch(`${apps[0].base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "Cue Hosted CAS",
        email: "barton.cory.m+audience-cue-hosted-cas@gmail.com",
        password: "audience-cue-hosted-password-2026",
        workspaceName: "Cue Hosted CAS",
        device: { deviceId: "audience-cue-hosted-cas-device" }
      })
    });
    const signupBody = await signupResponse.json();
    assert.equal(signupResponse.status, 200, JSON.stringify(signupBody) + apps[0].output.text);
    const token = signupBody.session?.token || [...mock.state.accessTokens.keys()][0];
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };
    const workspaceRow = tableRows(mock.state, "workspace_models")[0];
    workspaceRow.model.analytics = { lastCompiledAt: new Date().toISOString(), metrics: liveMetricsFixture() };
    workspaceRow.model.connectedAccounts = [{ id: "acct-ig", platform: "instagram", status: "connected" }];
    for (const event of responseEventsFixture()) {
      tableRows(mock.state, "response_events").push({
        id: crypto.randomUUID(),
        workspace_id: workspaceRow.workspace_id,
        user_id: workspaceRow.owner_user_id,
        provider: event.provider,
        platform: event.provider,
        provider_event_id: event.providerEventId,
        status: event.status,
        body_text: event.body,
        observed_at: event.observedAt
      });
    }

    const responses = await Promise.all(Array.from({ length: 10 }, (_, index) =>
      fetch(`${apps[index % apps.length].base}/api/intelligence/brief`, {
        method: "POST",
        headers,
        body: JSON.stringify({ forceRefresh: true, mode: "deep" })
      }).then(async response => ({ status: response.status, body: await response.json() }))
    ));
    assert.equal(responses.every(item => item.status === 200), true, JSON.stringify(responses.map(item => ({ status: item.status, error: item.body?.error, reason: item.body?.brief?.fallbackReason, cached: item.body?.brief?.cached }))));
    assert.equal(responses.some(item => item.body?.brief?.usageRecordId), false);

    const successfulCalls = openai.calls.filter(call => call.status === 200).length;
    const failedCalls = openai.calls.filter(call => call.status === 502).length;
    const actualCost = 800 * 400000 / 1_000_000 + 220 * 1600000 / 1_000_000;
    const spendRow = tableRows(mock.state, "app_state").find(row => String(row.id || "").startsWith("openai-cue-spend:"));
    const spend = spendRow?.model?.spend || {};
    assert.ok(openai.calls.length >= 1, apps.map(app => app.output.text).join("\n"));
    assert.ok(successfulCalls >= 1);
    assert.notEqual(spend.costMicroUsd, 0);
    assert.equal(spend.costMicroUsd, successfulCalls * actualCost);
    assert.equal(spend.requestCount, successfulCalls);
    assert.ok(spend.costMicroUsd <= 10000);
    assert.ok(failedCalls >= 0);
  } finally {
    delete process.env.OPENAI_CUE_MOCK_DELAY_MS;
    delete process.env.OPENAI_CUE_MOCK_FAIL_EVERY;
    for (const app of apps) await stopChild(app.child);
    mock.server.close();
    await openai.close();
    for (const dataDir of dataDirs) await rm(dataDir, { recursive: true, force: true });
  }
});
