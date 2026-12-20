// Platform-funded ElevenLabs TTS, metering, BYOK fallback, and hosted tamper checks.
// Uses fake ElevenLabs and fake Supabase endpoints. Does not call production providers.
// Run from the repository root: node --test elevenlabs-platform-tts.contract.test.mjs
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

const ENCRYPTION_KEY = "elevenlabs-platform-tts-encryption-key";
const SESSION_SECRET = "elevenlabs-platform-tts-session-secret";
const PLATFORM_KEY = "platform-elevenlabs-key-do-not-leak";
const BYOK_KEY = "customer-elevenlabs-key-do-not-leak";
const VOICE_ID = "voicePlatform01";
const MODEL_ID = "eleven_multilingual_v2";
const CONTRACT_API_KEY = "elevenlabs-hosted-tts-key";
const OWNER_EMAIL_HOSTED = "barton.cory.m+elevenlabs-hosted@gmail.com";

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

function startElevenlabsMock() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    calls.push({
      method: req.method,
      url: req.url,
      apiKey: req.headers["xi-api-key"] || "",
      body: raw
    });
    const url = String(req.url || "");
    if (req.method === "GET" && url.startsWith("/v1/user")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        user_id: "el-user-1",
        first_name: "Casey",
        subscription: { tier: "creator", status: "active", character_count: 10, character_limit: 10000 }
      }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/v2/voices")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ voices: [{ voice_id: VOICE_ID, name: "Platform Voice", category: "premade" }] }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ model_id: MODEL_ID, name: "Multilingual", can_do_text_to_speech: true }]));
      return;
    }
    if (req.method === "POST" && url.includes("/v1/text-to-speech/")) {
      if (Number(process.env.ELEVENLABS_TTS_MOCK_DELAY_MS || 0) > 0) {
        await new Promise(resolve => setTimeout(resolve, Number(process.env.ELEVENLABS_TTS_MOCK_DELAY_MS)));
      }
      if (raw.includes("FORCE_ELEVENLABS_FAIL")) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "synthetic elevenlabs failure" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/mpeg" });
      res.end(Buffer.from("ID3fake-mp3"));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "unexpected elevenlabs path" }));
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

async function startApp({ dataDir, elevenlabsBase, apiKey = "", extraEnv = {} }) {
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
      ELEVENLABS_API_BASE_URL: elevenlabsBase,
      ELEVENLABS_API_KEY: apiKey,
      ELEVENLABS_DEFAULT_MODEL_ID: MODEL_ID,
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

async function signup(base, email) {
  const response = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "ElevenLabs Owner",
      email,
      password: "elevenlabs-platform-password-1",
      workspaceName: "ElevenLabs Workspace"
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

async function readLocalDocument(dataDir) {
  return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
}

async function writeLocalUsage(dataDir, workspaceId, usage) {
  const document = await readLocalDocument(dataDir);
  document.workspaces[workspaceId].content.elevenlabsTtsUsage = usage;
  await writeFile(path.join(dataDir, "model.json"), `${JSON.stringify(document)}\n`);
}

function previousUtcMonthPeriod(now = new Date()) {
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
  return `${previous.getUTCFullYear()}-${String(previous.getUTCMonth() + 1).padStart(2, "0")}`;
}

test("readiness without ELEVENLABS_API_KEY stays helpful and does not demand a mandatory customer key", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "elevenlabs-no-key-"));
  const mock = await startElevenlabsMock();
  const app = await startApp({ dataDir, elevenlabsBase: mock.base, apiKey: "" });
  try {
    const readiness = await (await fetch(`${app.base}/api/elevenlabs/readiness`)).json();
    assert.equal(readiness.ok, true);
    assert.equal(readiness.ready, false);
    assert.equal(readiness.platformFundedReady, false);
    assert.equal(readiness.byokFallbackAvailable, true);
    assert.match(readiness.nextAction, /awaiting the server ElevenLabs key/i);
    assert.match(readiness.connectionModel, /Advanced: Use your own ElevenLabs API key/);
    assert.equal(JSON.stringify(readiness).includes(PLATFORM_KEY), false);
    const session = await signup(app.base, `barton.cory.m+el-nokey-${Date.now()}@gmail.com`);
    const catalog = await fetch(`${app.base}/api/elevenlabs/catalog`, {
      headers: { Authorization: `Bearer ${session.session.token}` }
    });
    const catalogBody = await catalog.json();
    assert.equal(catalog.status, 409, JSON.stringify(catalogBody));
    assert.match(catalogBody.error, /awaiting the server ElevenLabs key/i);
    assert.equal(mock.calls.length, 0);
  } finally {
    await stopChild(app.child);
    await mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("platform-funded TTS generates audio, meters characters, enforces quota, and rolls over on the UTC month", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "elevenlabs-platform-"));
  const mock = await startElevenlabsMock();
  let app = await startApp({ dataDir, elevenlabsBase: mock.base, apiKey: PLATFORM_KEY });
  try {
    const readiness = await (await fetch(`${app.base}/api/elevenlabs/readiness`)).json();
    assert.equal(readiness.ready, true);
    assert.equal(readiness.platformFundedReady, true);
    assert.equal(readiness.status, "platform-funded-ready");
    const session = await signup(app.base, `barton.cory.m+el-platform-${Date.now()}@gmail.com`);
    const auth = { Authorization: `Bearer ${session.session.token}` };
    const catalog = await fetch(`${app.base}/api/elevenlabs/catalog`, { headers: auth });
    const catalogBody = await catalog.json();
    assert.equal(catalog.status, 200, JSON.stringify(catalogBody) + app.output.text);
    assert.equal(catalogBody.mode, "platform-funded");
    assert.equal(catalogBody.voices[0].id, VOICE_ID);
    assert.equal(mock.calls.every(call => call.apiKey === PLATFORM_KEY), true);

    const generated = await fetch(`${app.base}/api/elevenlabs/text-to-speech`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Launch day voiceover",
        voiceId: VOICE_ID,
        modelId: MODEL_ID,
        live: true,
        approved: true,
        confirm: "GENERATE_ELEVENLABS_AUDIO"
      })
    });
    assert.equal(generated.status, 200, await generated.clone().text() + app.output.text);
    assert.equal(generated.headers.get("x-social-cues-elevenlabs-mode"), "platform-funded");
    assert.equal(Buffer.from(await generated.arrayBuffer()).toString("utf8").includes("ID3fake-mp3"), true);

    const usage = await (await fetch(`${app.base}/api/elevenlabs/usage`, { headers: auth })).json();
    assert.equal(usage.mode, "platform-funded");
    assert.equal(usage.usage.charactersUsed, "Launch day voiceover".length);
    assert.equal(JSON.stringify(usage).includes(PLATFORM_KEY), false);

    await stopChild(app.child);
    const studioCap = 250000;
    await writeLocalUsage(dataDir, session.workspace.id, {
      period: new Date().toISOString().slice(0, 7),
      charactersUsed: studioCap - 5,
      requestCount: 9,
      characterLimitOverride: null
    });
    app = await startApp({ dataDir, elevenlabsBase: mock.base, apiKey: PLATFORM_KEY });
    const login = await fetch(`${app.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: session.user.email, password: "elevenlabs-platform-password-1" })
    });
    const loginBody = await login.json();
    const blocked = await fetch(`${app.base}/api/elevenlabs/text-to-speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${loginBody.session.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "This line is too long",
        voiceId: VOICE_ID,
        modelId: MODEL_ID,
        live: true,
        approved: true,
        confirm: "GENERATE_ELEVENLABS_AUDIO"
      })
    });
    const blockedBody = await blocked.json();
    assert.equal(blocked.status, 429, JSON.stringify(blockedBody));
    assert.match(blockedBody.error, /remaining this UTC month/);

    await stopChild(app.child);
    await writeLocalUsage(dataDir, session.workspace.id, {
      period: previousUtcMonthPeriod(),
      charactersUsed: studioCap,
      requestCount: 12,
      characterLimitOverride: null
    });
    app = await startApp({ dataDir, elevenlabsBase: mock.base, apiKey: PLATFORM_KEY });
    const rolloverLogin = await fetch(`${app.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: session.user.email, password: "elevenlabs-platform-password-1" })
    });
    const rolloverBody = await rolloverLogin.json();
    const rolled = await fetch(`${app.base}/api/elevenlabs/text-to-speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rolloverBody.session.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Rollover works",
        voiceId: VOICE_ID,
        live: true,
        approved: true,
        confirm: "GENERATE_ELEVENLABS_AUDIO"
      })
    });
    assert.equal(rolled.status, 200, await rolled.clone().text() + app.output.text);
    const afterRollover = await (await fetch(`${app.base}/api/elevenlabs/usage`, {
      headers: { Authorization: `Bearer ${rolloverBody.session.token}` }
    })).json();
    assert.equal(afterRollover.usage.charactersUsed, "Rollover works".length);
    assert.equal(afterRollover.usage.period, new Date().toISOString().slice(0, 7));
  } finally {
    await stopChild(app.child);
    await mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("optional BYOK fallback still generates with the customer key and local model saves cannot reset platform usage", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "elevenlabs-byok-"));
  const mock = await startElevenlabsMock();
  const app = await startApp({ dataDir, elevenlabsBase: mock.base, apiKey: PLATFORM_KEY });
  try {
    const session = await signup(app.base, `barton.cory.m+el-byok-${Date.now()}@gmail.com`);
    const auth = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    const connected = await fetch(`${app.base}/api/elevenlabs/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ apiKey: BYOK_KEY })
    });
    const connectedBody = await connected.json();
    assert.equal(connected.status, 200, JSON.stringify(connectedBody) + app.output.text);
    assert.equal(JSON.stringify(connectedBody).includes(BYOK_KEY), false);

    const generated = await fetch(`${app.base}/api/elevenlabs/text-to-speech`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        text: "Customer owned voice",
        voiceId: VOICE_ID,
        modelId: MODEL_ID,
        live: true,
        approved: true,
        confirm: "GENERATE_ELEVENLABS_AUDIO"
      })
    });
    assert.equal(generated.status, 200, await generated.clone().text());
    assert.equal(generated.headers.get("x-social-cues-elevenlabs-mode"), "byok");
    assert.equal(mock.calls.some(call => call.apiKey === BYOK_KEY && String(call.url).includes("/text-to-speech/")), true);
    assert.equal(mock.calls.some(call => call.apiKey === PLATFORM_KEY && String(call.url).includes("/text-to-speech/")), false);

    const model = await (await fetch(`${app.base}/api/model`, { headers: auth })).json();
    const forged = {
      operationId: `forge-el-${Date.now()}`,
      kind: "model-save",
      expectedRevision: model.persistence.revision,
      request: {
        ...model,
        elevenlabsTtsUsage: {
          period: "1999-01",
          charactersUsed: 0,
          requestCount: 0,
          characterLimitOverride: 999999
        }
      }
    };
    const save = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(forged)
    });
    assert.equal(save.status, 200, await save.text());
    const stored = await readLocalDocument(dataDir);
    const usage = stored.workspaces[session.workspace.id].content.elevenlabsTtsUsage || {};
    assert.notEqual(usage.characterLimitOverride, 999999);
    assert.notEqual(usage.period, "1999-01");
  } finally {
    await stopChild(app.child);
    await mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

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

function tableRows(state, table) {
  if (!state.tables.has(table)) state.tables.set(table, []);
  return state.tables.get(table);
}

function filterMatches(row, field, expression) {
  const value = row?.[field];
  if (expression.startsWith("eq.")) return String(value ?? "") === expression.slice(3);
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
      if (url.pathname.startsWith("/rest/v1/")) {
        const table = url.pathname.slice("/rest/v1/".length).split("/")[0];
        const rows = tableRows(state, table);
        if (req.method === "GET") return json(res, 200, filteredRows(rows, url));
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          if (table === "workspace_models" && state.workspaceWriteDelayMs) {
            await new Promise(resolve => setTimeout(resolve, state.workspaceWriteDelayMs));
          }
          const prefer = String(req.headers.prefer || "");
          if (prefer.includes("resolution=ignore-duplicates")) {
            const incoming = Array.isArray(body) ? body : [body];
            const rows = tableRows(state, table);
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

test("hosted POST /api/model cannot reset or forge ElevenLabs usage and keeps other server-owned registry keys", async () => {
  const mock = createMockSupabase();
  mock.server.listen(0, "127.0.0.1");
  await once(mock.server, "listening");
  const mockAddress = mock.server.address();
  const mockBaseUrl = `http://127.0.0.1:${mockAddress.port}`;
  const elevenlabs = await startElevenlabsMock();
  const dataDir = await mkdtemp(path.join(tmpdir(), "elevenlabs-hosted-"));
  const app = await startApp({
    dataDir,
    elevenlabsBase: elevenlabs.base,
    apiKey: PLATFORM_KEY,
    extraEnv: {
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      SUPABASE_ENABLED: "true",
      SUPABASE_URL: mockBaseUrl,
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
        name: "ElevenLabs Hosted Owner",
        email: OWNER_EMAIL_HOSTED,
        password: "elevenlabs-hosted-password-2026",
        workspaceName: "ElevenLabs Hosted Workspace",
        device: { deviceId: "elevenlabs-hosted-device" }
      })
    });
    const signupBody = await signupResponse.json();
    assert.equal(signupResponse.status, 200, JSON.stringify(signupBody) + app.output.text);
    const token = signupBody.session?.token
      || [...mock.state.accessTokens.keys()][0]
      || decodeURIComponent(String(signupResponse.headers.get("set-cookie") || "").match(/sc_session=([^;]+)/)?.[1] || "");
    assert.ok(token, JSON.stringify(signupBody));
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Origin: "https://socialcuesapp.com"
    };

    const generated = await fetch(`${app.base}/api/elevenlabs/text-to-speech`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "Hosted meter",
        voiceId: VOICE_ID,
        modelId: MODEL_ID,
        live: true,
        approved: true,
        confirm: "GENERATE_ELEVENLABS_AUDIO"
      })
    });
    assert.equal(generated.status, 200, await generated.clone().text() + app.output.text);

    const workspaceRow = tableRows(mock.state, "workspace_models")[0];
    assert.ok(workspaceRow?.model, "hosted generation must persist the workspace model");
    const storedUsage = workspaceRow.model.elevenlabsTtsUsage;
    assert.equal(storedUsage.charactersUsed, "Hosted meter".length);

    const registry = tableRows(mock.state, "app_state").find(row => row.id === "primary")?.model || {};
    registry.heygenOAuthStates = [{ provider: "heygen", stateHash: "keep-heygen" }];
    registry.opusclipOAuthClient = { clientId: "keep-opusclip" };
    registry.commentToDmRuntime = { processedCommentIds: ["keep-comment"], hourly: { used: 2 }, daily: { used: 3 } };

    const loaded = await fetch(`${app.base}/api/model`, { headers: authHeaders });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + app.output.text);
    assert.equal(loadedBody.elevenlabsTtsUsage.charactersUsed, "Hosted meter".length);
    assert.equal(loadedBody.heygenOAuthStates, undefined);
    assert.equal(loadedBody.opusclipOAuthClient, undefined);

    const forged = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...loadedBody,
        elevenlabsTtsUsage: {
          period: "1999-01",
          charactersUsed: 0,
          requestCount: 0,
          characterLimitOverride: 999999
        },
        heygenOAuthStates: [{ provider: "heygen", stateHash: "forged-heygen" }],
        opusclipOAuthClient: { clientId: "forged" },
        commentToDmRuntime: { processedCommentIds: [], hourly: { used: 0 }, daily: { used: 0 } },
        xUsage: { posts: 0 }
      })
    });
    const forgedBody = await forged.json();
    assert.equal(forged.status, 200, JSON.stringify(forgedBody) + app.output.text);

    const after = tableRows(mock.state, "workspace_models")[0].model.elevenlabsTtsUsage;
    assert.equal(after.charactersUsed, "Hosted meter".length);
    assert.notEqual(after.characterLimitOverride, 999999);
    assert.notEqual(after.period, "1999-01");
    const afterRegistry = tableRows(mock.state, "app_state").find(row => row.id === "primary")?.model || {};
    assert.deepEqual(afterRegistry.heygenOAuthStates, [{ provider: "heygen", stateHash: "keep-heygen" }]);
    assert.deepEqual(afterRegistry.opusclipOAuthClient, { clientId: "keep-opusclip" });
    assert.equal(JSON.stringify(afterRegistry).includes("forged"), false);
    assert.equal(JSON.stringify(forgedBody).includes(PLATFORM_KEY), false);
  } finally {
    await stopChild(app.child);
    mock.server.close();
    await elevenlabs.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

function hostedUsage(mock) {
  const dedicated = tableRows(mock.state, "app_state").find(row => String(row.id || "").startsWith("elevenlabs-tts:"));
  if (dedicated?.model?.usage) return dedicated.model.usage;
  return tableRows(mock.state, "workspace_models")[0]?.model?.elevenlabsTtsUsage || {};
}

async function bootHostedElevenlabs() {
  const mock = createMockSupabase();
  mock.server.listen(0, "127.0.0.1");
  await once(mock.server, "listening");
  const mockAddress = mock.server.address();
  const mockBaseUrl = `http://127.0.0.1:${mockAddress.port}`;
  const elevenlabs = await startElevenlabsMock();
  const dataDir = await mkdtemp(path.join(tmpdir(), "elevenlabs-hosted-race-"));
  const app = await startApp({
    dataDir,
    elevenlabsBase: elevenlabs.base,
    apiKey: PLATFORM_KEY,
    extraEnv: {
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      SUPABASE_ENABLED: "true",
      SUPABASE_URL: mockBaseUrl,
      SUPABASE_ANON_KEY: CONTRACT_API_KEY,
      SUPABASE_SECRET_KEY: CONTRACT_API_KEY,
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      ACCOUNT_SIGNUP_OWNER_EMAILS: OWNER_EMAIL_HOSTED,
      SOCIAL_CUES_PROMO_CODES: "[]"
    }
  });
  const originHeaders = { Origin: "https://socialcuesapp.com" };
  const signupResponse = await fetch(`${app.base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...originHeaders },
    body: JSON.stringify({
      name: "ElevenLabs Hosted Owner",
      email: OWNER_EMAIL_HOSTED,
      password: "elevenlabs-hosted-password-2026",
      workspaceName: "ElevenLabs Hosted Workspace",
      device: { deviceId: "elevenlabs-hosted-race-device" }
    })
  });
  const signupBody = await signupResponse.json();
  assert.equal(signupResponse.status, 200, JSON.stringify(signupBody) + app.output.text);
  const token = signupBody.session?.token
    || [...mock.state.accessTokens.keys()][0]
    || decodeURIComponent(String(signupResponse.headers.get("set-cookie") || "").match(/sc_session=([^;]+)/)?.[1] || "");
  assert.ok(token, JSON.stringify(signupBody));
  return {
    mock,
    app,
    elevenlabs,
    dataDir,
    authHeaders: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Origin: "https://socialcuesapp.com"
    },
    async close() {
      await stopChild(app.child);
      mock.server.close();
      await elevenlabs.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  };
}

async function generateHosted(ctx, text) {
  return fetch(`${ctx.app.base}/api/elevenlabs/text-to-speech`, {
    method: "POST",
    headers: ctx.authHeaders,
    body: JSON.stringify({
      text,
      voiceId: VOICE_ID,
      modelId: MODEL_ID,
      live: true,
      approved: true,
      confirm: "GENERATE_ELEVENLABS_AUDIO"
    })
  });
}

test("hosted parallel TTS reservations keep every character and cannot overspend the monthly cap", async () => {
  const ctx = await bootHostedElevenlabs();
  try {
    const responses = await Promise.all([
      generateHosted(ctx, "1234567890"),
      generateHosted(ctx, "abcdefghij"),
      generateHosted(ctx, "ABCDEFGHIJ")
    ]);
    for (const response of responses) {
      assert.equal(response.status, 200, await response.clone().text() + ctx.app.output.text);
    }
    assert.equal(hostedUsage(ctx.mock).charactersUsed, 30);

    const workspaceRow = tableRows(ctx.mock.state, "workspace_models")[0];
    const seeded = {
      period: new Date().toISOString().slice(0, 7),
      charactersUsed: 249985,
      requestCount: 4,
      characterLimitOverride: null,
      lastGeneratedAt: new Date().toISOString(),
      lastGenerationCharacters: 10,
      updatedAt: new Date().toISOString()
    };
    workspaceRow.model.elevenlabsTtsUsage = seeded;
    const dedicated = tableRows(ctx.mock.state, "app_state").find(row => String(row.id || "").startsWith("elevenlabs-tts:"));
    assert.ok(dedicated, "hosted metering must persist a dedicated app_state usage row");
    dedicated.model = { ...(dedicated.model || {}), usage: seeded };
    dedicated.updated_at = new Date().toISOString();

    const capped = await Promise.all([
      generateHosted(ctx, "1234567890"),
      generateHosted(ctx, "abcdefghij"),
      generateHosted(ctx, "ABCDEFGHIJ")
    ]);
    const statuses = capped.map(response => response.status).sort();
    assert.deepEqual(statuses, [200, 429, 429]);
    assert.equal(hostedUsage(ctx.mock).charactersUsed, 249995);
    assert.ok(hostedUsage(ctx.mock).charactersUsed <= 250000);
  } finally {
    await ctx.close();
  }
});

test("a stale hosted POST /api/model save cannot roll the ElevenLabs meter backward", async () => {
  const ctx = await bootHostedElevenlabs();
  try {
    const first = await generateHosted(ctx, "1234567890");
    assert.equal(first.status, 200, await first.clone().text() + ctx.app.output.text);
    assert.equal(hostedUsage(ctx.mock).charactersUsed, 10);

    const loaded = await fetch(`${ctx.app.base}/api/model`, { headers: ctx.authHeaders });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + ctx.app.output.text);
    assert.equal(loadedBody.elevenlabsTtsUsage.charactersUsed, 10);

    ctx.mock.state.workspaceWriteDelayMs = 350;
    const staleSave = fetch(`${ctx.app.base}/api/model`, {
      method: "POST",
      headers: ctx.authHeaders,
      body: JSON.stringify({
        ...loadedBody,
        workspace: { ...(loadedBody.workspace || {}), name: "Stale meter save" }
      })
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    const second = await generateHosted(ctx, "abcdefghij");
    assert.equal(second.status, 200, await second.clone().text() + ctx.app.output.text);
    const staleResponse = await staleSave;
    assert.equal(staleResponse.status, 200, await staleResponse.text() + ctx.app.output.text);
    ctx.mock.state.workspaceWriteDelayMs = 0;

    assert.equal(hostedUsage(ctx.mock).charactersUsed, 20);
    const after = await (await fetch(`${ctx.app.base}/api/model`, { headers: ctx.authHeaders })).json();
    assert.equal(after.elevenlabsTtsUsage.charactersUsed, 20);
    assert.equal(tableRows(ctx.mock.state, "workspace_models")[0].model.elevenlabsTtsUsage.charactersUsed, 20);
  } finally {
    await ctx.close();
  }
});
