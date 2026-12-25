// Mastodon dynamic OAuth checks. Runs the real Social Cues server with a fake instance.
// Run from the repository root: node --test mastodon-oauth.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const ENCRYPTION_KEY = "mastodon-oauth-test-encryption-key";
const SESSION_SECRET = "mastodon-oauth-test-session-secret";
const ACCESS_TOKEN = "synthetic-mastodon-access-ok";
const CLIENT_ID = "mastodon-client-id";
const CLIENT_SECRET = "mastodon-client-secret";
const ACCOUNT_ID = "10987654321";
const INTERCEPTED_DNS_HREF = new URL("./test-support/intercepted-dns.mjs", import.meta.url).href;

function decryptCredential(record, keyMaterial = ENCRYPTION_KEY) {
  const key = crypto.createHash("sha256").update(keyMaterial).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(record.tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(record.value, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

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

function mastodonAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "mastodon" && value.oauthProvider === "mastodon") found.push(value);
    for (const child of Object.values(value)) walk(child);
  };
  walk(document);
  return found;
}

test("Mastodon dynamic registration, PKCE callback, posting, client reuse, and SSRF stay on the fake instance", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "mastodon-oauth-"));
  const mockLog = path.join(dataDir, "mastodon-mock.ndjson");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import ${JSON.stringify(INTERCEPTED_DNS_HREF)};
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.MASTODON_OAUTH_MOCK_LOG || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    const method = String(init.method || "GET").toUpperCase();
    await record({ host: target.hostname, path: target.pathname, method, idempotency: init.headers?.["Idempotency-Key"] || init.headers?.["idempotency-key"] || "" });
    if (target.hostname === "mastodon.social" && target.pathname === "/api/v1/apps" && method === "POST") {
      const payload = JSON.parse(String(init.body || "{}"));
      await record({ registration: payload });
      return jsonResponse({ client_id: "${CLIENT_ID}", client_secret: "${CLIENT_SECRET}", vapid_key: "vapid" });
    }
    if (target.hostname === "mastodon.social" && target.pathname === "/oauth/token") {
      const body = new URLSearchParams(String(init.body || ""));
      if (!body.get("code_verifier") || body.get("client_secret") !== "${CLIENT_SECRET}") return jsonResponse({ error: "invalid_request" }, 400);
      return jsonResponse({ access_token: "${ACCESS_TOKEN}", token_type: "Bearer", scope: "read write:statuses" });
    }
    if (target.hostname === "mastodon.social" && target.pathname === "/api/v1/accounts/verify_credentials") {
      return jsonResponse({ id: "${ACCOUNT_ID}", username: "socialcues", acct: "socialcues", display_name: "Social Cues", url: "https://mastodon.social/@socialcues" });
    }
    if (target.hostname === "mastodon.social" && target.pathname === "/api/v1/statuses" && method === "POST") {
      return jsonResponse({ id: "555", content: "posted" });
    }
    await record({ blocked: target.origin });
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
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: "http://127.0.0.1:9",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      MASTODON_OAUTH_MOCK_LOG: mockLog
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });

  async function readCalls() {
    try {
      return (await readFile(mockLog, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }
  async function readDocument() {
    return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
  }

  try {
    await waitForServer(base, child, () => output.text);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Mastodon Owner",
        email: `barton.cory.m+mastodon-oauth-${Date.now()}@gmail.com`,
        password: "mastodon-oauth-password-2026",
        workspaceName: "Mastodon OAuth Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const authHeaders = { Authorization: `Bearer ${signupBody.session?.token || ""}`, "Content-Type": "application/json" };

    for (const bad of [
      "http://mastodon.social",
      "https://127.0.0.1",
      "https://localhost",
      "https://169.254.169.254",
      "https://10.1.2.3",
      "https://192.168.0.20"
    ]) {
      const rejected = await fetch(`${base}/api/oauth/connect-url?provider=mastodon&instance=${encodeURIComponent(bad)}`, { headers: authHeaders });
      assert.equal(rejected.ok, false, bad);
    }

    const started = await fetch(`${base}/api/oauth/mastodon/start`, { redirect: "manual", headers: authHeaders });
    assert.equal(started.status, 302, await started.text());
    const location = new URL(started.headers.get("location"));
    assert.equal(location.origin, "https://mastodon.social");
    assert.equal(location.pathname, "/oauth/authorize");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    const state = location.searchParams.get("state");
    const callsAfterFirst = await readCalls();
    assert.equal(callsAfterFirst.some(call => call.path === "/api/v1/apps"), true);

    const second = await fetch(`${base}/api/oauth/connect-url?provider=mastodon&instance=mastodon.social`, { headers: authHeaders });
    const secondBody = await second.json();
    assert.equal(second.status, 200, JSON.stringify(secondBody));
    const registrations = (await readCalls()).filter(call => call.path === "/api/v1/apps");
    assert.equal(registrations.length, 1);

    const document = await readDocument();
    const registry = document.shared?.mastodonOAuthClients || document.mastodonOAuthClients || {};
    assert.equal(registry["https://mastodon.social"]?.clientId, CLIENT_ID);
    assert.equal(JSON.stringify(document).includes(CLIENT_SECRET), false);

    const callback = await fetch(`${base}/api/oauth/mastodon/callback?code=masto-ok&state=${encodeURIComponent(state)}`, { headers: authHeaders });
    const callbackText = await callback.text();
    assert.equal(callback.status, 200, callbackText);
    assert.match(callbackText, /Mastodon connected/);
    assert.equal(callbackText.includes(ACCESS_TOKEN), false);

    const stored = mastodonAccounts(await readDocument()).at(-1);
    assert.equal(stored.providerAccountId, ACCOUNT_ID);
    assert.equal(stored.instanceOrigin, "https://mastodon.social");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);

    const publicModel = await fetch(`${base}/api/model`, { headers: authHeaders });
    const publicBody = await publicModel.json();
    assert.equal(publicBody.mastodonOAuthClients, undefined);
    assert.equal(JSON.stringify(publicBody).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(publicBody).includes(CLIENT_SECRET), false);

    const live = await fetch(`${base}/api/mastodon/post`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Hello federated world", live: true, visibility: "public" })
    });
    const liveBody = await live.json();
    assert.equal(live.status, 200, JSON.stringify(liveBody));
    assert.equal(liveBody.providerPostId, "555");
    assert.equal((await readCalls()).some(call => call.path === "/api/v1/statuses" && call.idempotency), true);

    const status = await fetch(`${base}/api/oauth/mastodon/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(statusBody.connected, true);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);

    const signedOut = await fetch(`${base}/api/mastodon/post`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "nope", live: true })
    });
    assert.equal(signedOut.status, 401);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("hosted workspace saves cannot wipe or forge Mastodon OAuth registry keys", async () => {
  const mockState = { authUsers: new Map(), accessTokens: new Map(), tables: new Map() };
  const mock = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    const send = (status, value) => {
      const text = value === null ? "" : JSON.stringify(value);
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.headers.apikey !== "mastodon-hosted-key") return send(401, { message: "key" });
    if (url.pathname === "/auth/v1/signup" && req.method === "POST") {
      const user = {
        id: crypto.randomUUID(),
        email: String(body.email || "").toLowerCase(),
        password: String(body.password || ""),
        accessToken: `hosted-${crypto.randomBytes(8).toString("hex")}`
      };
      mockState.authUsers.set(user.email, user);
      mockState.accessTokens.set(user.accessToken, user.id);
      return send(200, { access_token: user.accessToken, refresh_token: "r", expires_in: 3600, token_type: "bearer", user: { id: user.id, email: user.email, email_confirmed_at: new Date().toISOString(), user_metadata: { name: "Owner" } } });
    }
    if (url.pathname === "/auth/v1/user") {
      const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const user = [...mockState.authUsers.values()].find(item => item.id === mockState.accessTokens.get(token));
      if (!user) return send(401, { message: "no" });
      return send(200, { id: user.id, email: user.email, email_confirmed_at: new Date().toISOString(), user_metadata: { name: "Owner" } });
    }
    if (url.pathname === "/rest/v1/rpc/social_cues_claim_auth_rate_limit") return send(200, [{ allowed: true, remaining: 20, retry_after_seconds: 0 }]);
    if (url.pathname.startsWith("/rest/v1/")) {
      const table = url.pathname.slice("/rest/v1/".length).split("/")[0];
      if (!mockState.tables.has(table)) mockState.tables.set(table, []);
      const rows = mockState.tables.get(table);
      if (req.method === "GET") return send(200, rows);
      if (req.method === "POST") {
        const incoming = Array.isArray(body) ? body : [body];
        for (const value of incoming) {
          const index = rows.findIndex(row => (table === "app_state" && row.id === value.id) || (table === "workspace_models" && row.workspace_id === value.workspace_id) || row.id === value.id);
          if (index >= 0) rows[index] = { ...rows[index], ...value };
          else rows.push(value);
        }
        return send(201, incoming);
      }
      if (req.method === "PATCH") return send(200, rows);
    }
    return send(404, { message: "missing" });
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "mastodon-hosted-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SUPABASE_URL: mockBase,
      SUPABASE_ANON_KEY: "mastodon-hosted-key",
      SUPABASE_SECRET_KEY: "mastodon-hosted-key",
      SUPABASE_ENABLED: "true",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      SOCIAL_CUES_DATA_DIR: dataDir,
      SOCIAL_CUES_PROMO_CODES: "[]",
      SENTRY_DSN: "",
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+mastodon-hosted@gmail.com"
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const output = { text: "" };
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://socialcuesapp.com" },
      body: JSON.stringify({
        name: "Mastodon Hosted Owner",
        email: "barton.cory.m+mastodon-hosted@gmail.com",
        password: "mastodon-hosted-password-2026",
        workspaceName: "Mastodon Hosted",
        device: { deviceId: "mastodon-hosted-device" }
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const token = signupBody.session?.token || [...mockState.accessTokens.keys()][0];
    const registryRow = (mockState.tables.get("app_state") || []).find(row => row.id === "primary");
    registryRow.model = {
      ...(registryRow.model || {}),
      mastodonOAuthStates: [{ provider: "mastodon", state: "keep-mastodon-state" }],
      mastodonOAuthClients: { "https://mastodon.social": { clientId: "keep-mastodon-client" } },
      blueskyOAuthStates: [{ provider: "bluesky", state: "keep-bluesky" }],
      heygenOAuthStates: [{ provider: "heygen", stateHash: "keep-heygen" }],
      opusclipOAuthClient: { clientId: "keep-opusclip-client" },
      commentToDmRuntime: { keep: true }
    };
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };
    const loaded = await (await fetch(`${base}/api/model`, { headers: authHeaders })).json();
    assert.equal(loaded.mastodonOAuthClients, undefined);
    const forged = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...loaded,
        mastodonOAuthClients: { "https://evil.example": { clientId: "forged" } },
        mastodonOAuthStates: [{ state: "forged" }],
        blueskyOAuthStates: [{ state: "forged" }]
      })
    });
    assert.equal(forged.status, 200);
    const persisted = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    assert.equal(persisted.mastodonOAuthClients?.["https://mastodon.social"]?.clientId, "keep-mastodon-client");
    assert.equal(persisted.mastodonOAuthStates?.[0]?.state, "keep-mastodon-state");
    assert.equal(persisted.blueskyOAuthStates?.[0]?.state, "keep-bluesky");
    assert.equal(persisted.opusclipOAuthClient?.clientId, "keep-opusclip-client");
    assert.equal(JSON.stringify(persisted).includes("forged"), false);
  } finally {
    await stopChild(child);
    mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("hosted Mastodon disconnect clears normalized rows and stays disconnected", async () => {
  const mockState = { authUsers: new Map(), accessTokens: new Map(), tables: new Map() };
  const mock = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    const send = (status, value) => {
      const text = value === null ? "" : JSON.stringify(value);
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
      res.end(text);
    };
    const tableRows = table => {
      if (!mockState.tables.has(table)) mockState.tables.set(table, []);
      return mockState.tables.get(table);
    };
    const matches = (row, field, expression) => {
      if (expression.startsWith("eq.")) return String(row?.[field] ?? "") === expression.slice(3);
      if (expression.startsWith("in.(") && expression.endsWith(")")) {
        return expression.slice(4, -1).split(",").map(item => item.replace(/^"|"$/g, "")).includes(String(row?.[field] ?? ""));
      }
      return true;
    };
    if (req.headers.apikey !== "mastodon-hosted-e2e-key") return send(401, { message: "key" });
    if (url.pathname === "/auth/v1/signup" && req.method === "POST") {
      const user = {
        id: crypto.randomUUID(),
        email: String(body.email || "").toLowerCase(),
        password: String(body.password || ""),
        accessToken: `hosted-${crypto.randomBytes(8).toString("hex")}`
      };
      mockState.authUsers.set(user.email, user);
      mockState.accessTokens.set(user.accessToken, user.id);
      return send(200, { access_token: user.accessToken, refresh_token: "r", expires_in: 3600, token_type: "bearer", user: { id: user.id, email: user.email, email_confirmed_at: new Date().toISOString(), user_metadata: { name: "Owner" } } });
    }
    if (url.pathname === "/auth/v1/user") {
      const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const user = [...mockState.authUsers.values()].find(item => item.id === mockState.accessTokens.get(token));
      if (!user) return send(401, { message: "no" });
      return send(200, { id: user.id, email: user.email, email_confirmed_at: new Date().toISOString(), user_metadata: { name: "Owner" } });
    }
    if (url.pathname === "/rest/v1/rpc/social_cues_claim_auth_rate_limit") return send(200, [{ allowed: true, remaining: 20, retry_after_seconds: 0 }]);
    if (url.pathname.startsWith("/rest/v1/")) {
      const table = url.pathname.slice("/rest/v1/".length).split("/")[0];
      const rows = tableRows(table);
      const filtered = rows.filter(row => {
        for (const [field, expression] of url.searchParams.entries()) {
          if (["select", "order", "limit", "offset", "on_conflict"].includes(field)) continue;
          if (!matches(row, field, expression)) return false;
        }
        return true;
      });
      if (req.method === "GET") return send(200, filtered);
      if (req.method === "POST") {
        const incoming = Array.isArray(body) ? body : [body];
        const saved = [];
        for (const value of incoming) {
          const conflict = (url.searchParams.get("on_conflict") || (table === "app_state" ? "id" : table === "workspace_models" ? "workspace_id" : "id")).split(",");
          const index = rows.findIndex(row => conflict.every(key => String(row?.[key.trim()] ?? "") === String(value?.[key.trim()] ?? "")));
          const next = { ...value, id: value.id || crypto.randomUUID() };
          if (index >= 0) rows[index] = { ...rows[index], ...next };
          else rows.push(next);
          saved.push(index >= 0 ? rows[index] : next);
        }
        return send(201, saved);
      }
      if (req.method === "PATCH") return send(200, filtered);
      if (req.method === "DELETE") {
        mockState.tables.set(table, rows.filter(row => !filtered.includes(row)));
        return send(204, null);
      }
    }
    return send(404, { message: "missing" });
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "mastodon-hosted-e2e-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import ${JSON.stringify(INTERCEPTED_DNS_HREF)};
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    const method = String(init.method || "GET").toUpperCase();
    if (target.hostname === "mastodon.social" && target.pathname === "/api/v1/apps" && method === "POST") {
      return jsonResponse({ client_id: "${CLIENT_ID}", client_secret: "${CLIENT_SECRET}" });
    }
    if (target.hostname === "mastodon.social" && target.pathname === "/oauth/token") {
      return jsonResponse({ access_token: "${ACCESS_TOKEN}", token_type: "Bearer", scope: "read write:statuses" });
    }
    if (target.hostname === "mastodon.social" && target.pathname === "/api/v1/accounts/verify_credentials") {
      return jsonResponse({ id: "${ACCOUNT_ID}", username: "socialcues", acct: "socialcues", display_name: "Social Cues" });
    }
    throw new Error("External HTTP request blocked");
  }
  return originalFetch(input, init);
};
`);
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SUPABASE_URL: mockBase,
      SUPABASE_ANON_KEY: "mastodon-hosted-e2e-key",
      SUPABASE_SECRET_KEY: "mastodon-hosted-e2e-key",
      SUPABASE_ENABLED: "true",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      SOCIAL_CUES_DATA_DIR: dataDir,
      SOCIAL_CUES_PROMO_CODES: "[]",
      SENTRY_DSN: "",
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+mastodon-hosted-e2e@gmail.com"
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const output = { text: "" };
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://socialcuesapp.com" },
      body: JSON.stringify({
        name: "Mastodon Hosted E2E",
        email: "barton.cory.m+mastodon-hosted-e2e@gmail.com",
        password: "mastodon-hosted-e2e-password-2026",
        workspaceName: "Mastodon Hosted E2E",
        device: { deviceId: "mastodon-hosted-e2e-device" }
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const token = signupBody.session?.token || [...mockState.accessTokens.keys()][0];
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };
    const started = await fetch(`${base}/api/oauth/mastodon/start`, { redirect: "manual", headers: authHeaders });
    assert.equal(started.status, 302, `${await started.text()} ${output.text}`);
    const state = new URL(started.headers.get("location")).searchParams.get("state");
    const callback = await fetch(`${base}/api/oauth/mastodon/callback?code=masto-ok&state=${encodeURIComponent(state)}`, { headers: authHeaders });
    assert.equal(callback.status, 200, `${await callback.text()} ${output.text}`);
    const connected = await (await fetch(`${base}/api/oauth/mastodon/status`, { headers: authHeaders })).json();
    assert.equal(connected.connected, true, JSON.stringify(connected) + output.text);
    assert.equal((mockState.tables.get("provider_tokens") || []).length >= 1, true);
    const disconnect = await fetch(`${base}/api/mastodon/disconnect`, { method: "POST", headers: authHeaders, body: "{}" });
    assert.equal(disconnect.status, 200, JSON.stringify(await disconnect.json()) + output.text);
    const disconnected = await (await fetch(`${base}/api/oauth/mastodon/status`, { headers: authHeaders })).json();
    assert.equal(disconnected.connected, false, JSON.stringify(disconnected) + output.text);
    assert.equal((mockState.tables.get("provider_tokens") || []).length, 0);
    assert.equal((mockState.tables.get("connected_accounts") || []).filter(row => row.platform === "mastodon").length, 0);
  } finally {
    await stopChild(child);
    mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
