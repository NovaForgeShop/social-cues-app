// Hosted-mode persistence checks for Remote MCP OAuth registry keys.
// Uses a fake Supabase Auth/REST API. Does not call production Supabase.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const CONTRACT_API_KEY = "opusclip-hosted-registry-key";
const OWNER_EMAIL = "barton.cory.m+opusclip-hosted-registry@gmail.com";
const OWNER_PASSWORD = "opusclip-hosted-registry-password-2026";

const STORED_HEYGEN_STATES = Object.freeze([
  { provider: "heygen", stateHash: "hosted-heygen-keep", actorId: "other-user", expiresAt: Date.now() + 600_000 }
]);
const STORED_OPUSCLIP_STATES = Object.freeze([
  { provider: "opusclip", stateHash: "hosted-opusclip-keep", actorId: "other-user", expiresAt: Date.now() + 600_000 }
]);
const STORED_OPUSCLIP_CLIENT = Object.freeze({
  clientId: "stored-opusclip-dcr-client",
  clientSecret: { sealed: "stored-secret" },
  redirectUri: "https://socialcuesapp.com/api/oauth/opusclip/callback"
});
const STORED_HEYGEN_CLIENT = Object.freeze({
  clientId: "stored-heygen-client"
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
  const server = http.createServer(async (req, res) => {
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

function availablePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const selected = typeof address === "object" && address ? address.port : 0;
      probe.close(error => error ? reject(error) : resolve(selected));
    });
  });
}

async function waitForHealth(base, child, output) {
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

function persistedRegistry(state) {
  return tableRows(state, "app_state").find(row => row.id === "primary")?.model || null;
}

function assertRegistryIntact(registry, label) {
  assert.deepEqual(registry?.heygenOAuthStates, STORED_HEYGEN_STATES, `${label}: heygenOAuthStates`);
  assert.deepEqual(registry?.opusclipOAuthStates, STORED_OPUSCLIP_STATES, `${label}: opusclipOAuthStates`);
  assert.deepEqual(registry?.opusclipOAuthClient, STORED_OPUSCLIP_CLIENT, `${label}: opusclipOAuthClient`);
  assert.deepEqual(registry?.heygenOAuthClient, STORED_HEYGEN_CLIENT, `${label}: heygenOAuthClient`);
}

test("hosted workspace saves preserve Remote MCP OAuth registry keys and ignore forged client values", async () => {
  const mock = createMockSupabase();
  mock.server.listen(0, "127.0.0.1");
  await once(mock.server, "listening");
  const mockAddress = mock.server.address();
  const mockBaseUrl = `http://127.0.0.1:${mockAddress.port}`;
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "opusclip-hosted-registry-"));
  const output = { text: "" };
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      AUTH_SESSION_SECRET: "opusclip-hosted-registry-session-secret",
      OAUTH_TOKEN_ENCRYPTION_KEY: "opusclip-hosted-registry-encryption-key",
      SUPABASE_URL: mockBaseUrl,
      SUPABASE_ANON_KEY: CONTRACT_API_KEY,
      SUPABASE_SECRET_KEY: CONTRACT_API_KEY,
      SUPABASE_ENABLED: "true",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      SOCIAL_CUES_DATA_DIR: dataDir,
      SOCIAL_CUES_PROMO_CODES: "[]",
      SENTRY_DSN: "",
      ACCOUNT_SIGNUP_OWNER_EMAILS: OWNER_EMAIL
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForHealth(base, child, () => output.text);
    const originHeaders = { Origin: "https://socialcuesapp.com" };
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "OpusClip Hosted Owner",
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        workspaceName: "OpusClip Hosted Workspace",
        device: { deviceId: "opusclip-hosted-registry-device" }
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const token = signupBody.session?.token
      || [...mock.state.accessTokens.keys()][0]
      || decodeURIComponent(String(signup.headers.get("set-cookie") || "").match(/sc_session=([^;]+)/)?.[1] || "");
    assert.ok(token, JSON.stringify(signupBody));

    const registry = persistedRegistry(mock.state) || {};
    registry.heygenOAuthStates = structuredClone(STORED_HEYGEN_STATES);
    registry.opusclipOAuthStates = structuredClone(STORED_OPUSCLIP_STATES);
    registry.opusclipOAuthClient = structuredClone(STORED_OPUSCLIP_CLIENT);
    registry.heygenOAuthClient = structuredClone(STORED_HEYGEN_CLIENT);
    const appState = tableRows(mock.state, "app_state").find(row => row.id === "primary");
    assert.ok(appState, "hosted signup must persist the shared registry");
    appState.model = registry;

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Origin: "https://socialcuesapp.com"
    };
    const loaded = await fetch(`${base}/api/model`, { headers: authHeaders });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + output.text);
    assert.equal(loadedBody.opusclipOAuthClient, undefined);
    assert.equal(loadedBody.opusclipOAuthStates, undefined);
    assert.equal(loadedBody.heygenOAuthStates, undefined);

    const normalSave = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...loadedBody,
        workspace: { ...(loadedBody.workspace || {}), name: "OpusClip Hosted Workspace Saved" }
      })
    });
    const normalBody = await normalSave.json();
    assert.equal(normalSave.status, 200, JSON.stringify(normalBody) + output.text);
    assertRegistryIntact(persistedRegistry(mock.state), "normal workspace save");

    const forgedSave = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...loadedBody,
        opusclipOAuthClient: { clientId: "forged" },
        opusclipOAuthStates: [{ provider: "opusclip", stateHash: "forged-state" }],
        heygenOAuthStates: [{ provider: "heygen", stateHash: "forged-heygen" }],
        heygenOAuthClient: { clientId: "forged-heygen" }
      })
    });
    const forgedBody = await forgedSave.json();
    assert.equal(forgedSave.status, 200, JSON.stringify(forgedBody) + output.text);
    assertRegistryIntact(persistedRegistry(mock.state), "forged workspace save");
    assert.equal(JSON.stringify(persistedRegistry(mock.state)).includes("forged"), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      if (child.connected) child.send({ type: "social-cues-local-shutdown" });
      else child.kill();
      await Promise.race([once(child, "close"), new Promise(resolve => setTimeout(resolve, 4000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    mock.server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
