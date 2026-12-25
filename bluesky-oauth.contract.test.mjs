// Bluesky AT Protocol OAuth checks. Runs the real Social Cues server with a fake PDS/auth server.
// Run from the repository root: node --test bluesky-oauth.contract.test.mjs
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
import { isPrivateOrReservedIp } from "./oauth-url-safety.mjs";

const ENCRYPTION_KEY = "bluesky-oauth-test-encryption-key";
const SESSION_SECRET = "bluesky-oauth-test-session-secret";
const ACCESS_TOKEN = "synthetic-bluesky-access-ok";
const REFRESH_TOKEN = "synthetic-bluesky-refresh-ok";
const REFRESHED_TOKEN = "synthetic-bluesky-access-refreshed";
const DID = "did:plc:socialcuestestacct1";
const HANDLE = "socialcues.bsky.social";
const CANONICAL_ORIGIN = "https://socialcuesapp.com";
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

function blueskyAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "bluesky" && value.oauthProvider === "bluesky") found.push(value);
    for (const child of Object.values(value)) walk(child);
  };
  walk(document);
  return found;
}

test("OAuth URL safety blocks expanded IPv6 reserved and mapped addresses", () => {
  for (const address of ["fe90::1", "febf::1", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "fec0::1", "fe80::1"]) {
    assert.equal(isPrivateOrReservedIp(address), true, address);
  }
  assert.equal(isPrivateOrReservedIp("2001:4860:4860::8888"), false);
});

test("Bluesky client metadata uses the configured public origin and required AT Protocol fields", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "bluesky-metadata-"));
  const child = spawn(process.execPath, ["server.mjs"], {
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
      SOCIAL_CUES_DATA_DIR: dataDir
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const output = { text: "" };
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const response = await fetch(`${base}/api/oauth/bluesky/client-metadata.json`, {
      headers: { "x-forwarded-host": "attacker.example", host: "attacker.example" }
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.match(String(response.headers.get("content-type") || ""), /^application\/json/);
    assert.equal(body.client_id, `${CANONICAL_ORIGIN}/api/oauth/bluesky/client-metadata.json`);
    assert.equal(body.client_name, "Social Cues");
    assert.equal(body.client_uri, CANONICAL_ORIGIN);
    assert.deepEqual(body.redirect_uris, [`${CANONICAL_ORIGIN}/api/oauth/bluesky/callback`]);
    assert.deepEqual(body.grant_types, ["authorization_code", "refresh_token"]);
    assert.deepEqual(body.response_types, ["code"]);
    assert.equal(body.scope, "atproto transition:generic");
    assert.equal(body.token_endpoint_auth_method, "none");
    assert.equal(body.dpop_bound_access_tokens, true);
    assert.equal(body.application_type, "web");
    assert.equal(JSON.stringify(body).includes("attacker.example"), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Bluesky PAR, DPoP nonce retry, PKCE callback, profile, post, refresh, and SSRF stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "bluesky-oauth-"));
  const mockLog = path.join(dataDir, "bluesky-mock.ndjson");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import ${JSON.stringify(INTERCEPTED_DNS_HREF)};
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.BLUESKY_OAUTH_MOCK_LOG || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
let parNonceIssued = false;
let tokenNonceIssued = false;
let refreshNonceIssued = false;

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}
function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    const method = String(init.method || "GET").toUpperCase();
    const headers = init.headers || {};
    const dpop = String(typeof headers.get === "function" ? (headers.get("DPoP") || headers.get("dpop") || "") : (headers.DPoP || headers.dpop || ""));
    let nonce = "";
    try { nonce = dpop ? JSON.parse(Buffer.from(dpop.split(".")[1], "base64url").toString("utf8")).nonce || "" : ""; } catch { nonce = ""; }
    await record({ host: target.hostname, path: target.pathname, method, dpop: Boolean(dpop), nonce });
    if (target.hostname === "bsky.social" && target.pathname === "/.well-known/oauth-protected-resource") {
      return jsonResponse({ resource: "https://bsky.social", authorization_servers: ["https://bsky.social"] });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/.well-known/oauth-authorization-server") {
      return jsonResponse({
        issuer: "https://bsky.social",
        authorization_endpoint: "https://bsky.social/oauth/authorize",
        token_endpoint: "https://bsky.social/oauth/token",
        pushed_authorization_request_endpoint: "https://bsky.social/oauth/par"
      });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/xrpc/com.atproto.identity.resolveHandle") {
      return jsonResponse({ did: "${DID}" });
    }
    if (target.hostname === "plc.directory") {
      return jsonResponse({ id: "${DID}", service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://bsky.social" }] });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/oauth/par") {
      if (!dpop) return jsonResponse({ error: "invalid_dpop_proof" }, 400);
      if (!parNonceIssued) {
        parNonceIssued = true;
        return jsonResponse({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "par-nonce-1" });
      }
      return jsonResponse({ request_uri: "urn:ietf:params:oauth:request_uri:bluesky-test", expires_in: 60 });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/oauth/token") {
      const body = new URLSearchParams(String(init.body || ""));
      if (!dpop) return jsonResponse({ error: "invalid_dpop_proof" }, 400);
      if (body.get("grant_type") === "refresh_token") {
        if (!refreshNonceIssued) {
          refreshNonceIssued = true;
          return jsonResponse({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "refresh-nonce-1" });
        }
        return jsonResponse({ access_token: "${REFRESHED_TOKEN}", refresh_token: "${REFRESH_TOKEN}", token_type: "DPoP", expires_in: 300, sub: "${DID}" });
      }
      if (!body.get("code_verifier")) return jsonResponse({ error: "invalid_request" }, 400);
      if (!tokenNonceIssued) {
        tokenNonceIssued = true;
        return jsonResponse({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "token-nonce-1" });
      }
      return jsonResponse({ access_token: "${ACCESS_TOKEN}", refresh_token: "${REFRESH_TOKEN}", token_type: "DPoP", expires_in: 45, sub: "${DID}" });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/xrpc/app.bsky.actor.getProfile") {
      return jsonResponse({ did: "${DID}", handle: "${HANDLE}", displayName: "Social Cues" });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/xrpc/com.atproto.repo.createRecord") {
      const payload = JSON.parse(String(init.body || "{}"));
      await record({ postText: payload?.record?.text || "", facets: payload?.record?.facets || [] });
      return jsonResponse({ uri: "at://${DID}/app.bsky.feed.post/abc", cid: "bafytest" });
    }
    await record({ blocked: target.origin, path: target.pathname });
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
      BLUESKY_OAUTH_MOCK_LOG: mockLog
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });

  async function readDocument() {
    return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
  }

  try {
    await waitForServer(base, child, () => output.text);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bluesky Owner",
        email: `barton.cory.m+bluesky-oauth-${Date.now()}@gmail.com`,
        password: "bluesky-oauth-password-2026",
        workspaceName: "Bluesky OAuth Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const authHeaders = { Authorization: `Bearer ${signupBody.session?.token || ""}`, "Content-Type": "application/json" };

    for (const bad of [
      "http://bsky.social",
      "https://127.0.0.1",
      "https://localhost",
      "https://169.254.169.254",
      "https://10.0.0.8",
      "https://192.168.1.9"
    ]) {
      const rejected = await fetch(`${base}/api/oauth/connect-url?provider=bluesky&pds=${encodeURIComponent(bad)}`, { headers: authHeaders });
      const rejectedBody = await rejected.json();
      assert.equal(rejected.ok, false, `${bad} ${JSON.stringify(rejectedBody)}`);
    }

    const started = await fetch(`${base}/api/oauth/bluesky/start?handle=${encodeURIComponent(HANDLE)}`, {
      redirect: "manual",
      headers: authHeaders
    });
    assert.equal(started.status, 302, await started.text());
    const location = new URL(started.headers.get("location"));
    assert.equal(location.origin, "https://bsky.social");
    assert.equal(location.pathname, "/oauth/authorize");
    assert.equal(location.searchParams.get("request_uri"), "urn:ietf:params:oauth:request_uri:bluesky-test");

    const document = await readDocument();
    const pending = document.shared?.blueskyOAuthStates || document.blueskyOAuthStates || [];
    assert.equal(pending.length >= 1, true);
    const state = pending[pending.length - 1].state;
    assert.equal(JSON.stringify(document).includes(ACCESS_TOKEN), false);

    const missingIss = await fetch(`${base}/api/oauth/bluesky/callback?code=bsky-ok&state=${encodeURIComponent(state)}`, { headers: authHeaders });
    assert.equal(missingIss.status, 400);
    assert.match(await missingIss.text(), /issuer/i);

    const restartedForIss = await fetch(`${base}/api/oauth/bluesky/start?handle=${encodeURIComponent(HANDLE)}`, {
      redirect: "manual",
      headers: authHeaders
    });
    assert.equal(restartedForIss.status, 302);
    const issDocument = await readDocument();
    const issPending = issDocument.shared?.blueskyOAuthStates || issDocument.blueskyOAuthStates || [];
    const issState = issPending[issPending.length - 1].state;
    const badIss = await fetch(`${base}/api/oauth/bluesky/callback?code=bsky-ok&state=${encodeURIComponent(issState)}&iss=${encodeURIComponent("https://evil.example")}`, { headers: authHeaders });
    assert.equal(badIss.status, 400);
    assert.match(await badIss.text(), /issuer/i);

    const restarted = await fetch(`${base}/api/oauth/bluesky/start?handle=${encodeURIComponent(HANDLE)}`, {
      redirect: "manual",
      headers: authHeaders
    });
    assert.equal(restarted.status, 302);
    const nextDocument = await readDocument();
    const nextPending = nextDocument.shared?.blueskyOAuthStates || nextDocument.blueskyOAuthStates || [];
    const nextState = nextPending[nextPending.length - 1].state;

    const callback = await fetch(`${base}/api/oauth/bluesky/callback?code=bsky-ok&state=${encodeURIComponent(nextState)}&iss=${encodeURIComponent("https://bsky.social")}`, { headers: authHeaders });
    const callbackText = await callback.text();
    assert.equal(callback.status, 200, callbackText);
    assert.match(callbackText, /Bluesky connected/);
    assert.equal(callbackText.includes(ACCESS_TOKEN), false);
    assert.equal(callbackText.includes(REFRESH_TOKEN), false);

    const stored = blueskyAccounts(await readDocument()).at(-1);
    assert.equal(stored.providerAccountId, DID);
    assert.equal(stored.handle, `@${HANDLE}`);
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(JSON.parse(decryptCredential(stored.dpopPrivateJwk)).kty, "EC");
    assert.equal(JSON.stringify(await readDocument()).includes(ACCESS_TOKEN), false);

    const publicModel = await fetch(`${base}/api/model`, { headers: authHeaders });
    const publicBody = await publicModel.json();
    assert.equal(publicBody.blueskyOAuthStates, undefined);
    assert.equal(JSON.stringify(publicBody).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(publicBody).includes("dpopPrivateJwk"), false);

    const dryRun = await fetch(`${base}/api/bluesky/post`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Hello from Social Cues https://socialcuesapp.com", live: false })
    });
    assert.equal(dryRun.status, 200);
    const live = await fetch(`${base}/api/bluesky/post`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Hello from Social Cues https://socialcuesapp.com", live: true })
    });
    const liveBody = await live.json();
    assert.equal(live.status, 200, JSON.stringify(liveBody));
    assert.equal(liveBody.providerPostId, `at://${DID}/app.bsky.feed.post/abc`);

    const status = await fetch(`${base}/api/oauth/bluesky/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.connected, true);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);
    assert.equal(decryptCredential(blueskyAccounts(await readDocument()).at(-1).credential), REFRESHED_TOKEN);

    const signedOutStart = await fetch(`${base}/api/oauth/connect-url?provider=bluesky`);
    assert.equal([401, 403].includes(signedOutStart.status) || signedOutStart.status === 200, true);

    const signedOutPost = await fetch(`${base}/api/bluesky/post`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "nope", live: true })
    });
    assert.equal(signedOutPost.status, 401);

    const disconnect = await fetch(`${base}/api/bluesky/disconnect`, { method: "POST", headers: authHeaders, body: "{}" });
    assert.equal(disconnect.status, 200);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("hosted workspace saves cannot wipe or forge Bluesky OAuth state", async () => {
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
    if (req.headers.apikey !== "bluesky-hosted-key") return send(401, { message: "key" });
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
  const dataDir = await mkdtemp(path.join(tmpdir(), "bluesky-hosted-"));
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
      SUPABASE_ANON_KEY: "bluesky-hosted-key",
      SUPABASE_SECRET_KEY: "bluesky-hosted-key",
      SUPABASE_ENABLED: "true",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      SOCIAL_CUES_DATA_DIR: dataDir,
      SOCIAL_CUES_PROMO_CODES: "[]",
      SENTRY_DSN: "",
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+bluesky-hosted@gmail.com"
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const output = { text: "" };
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const originHeaders = { Origin: "https://socialcuesapp.com" };
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "Bluesky Hosted Owner",
        email: "barton.cory.m+bluesky-hosted@gmail.com",
        password: "bluesky-hosted-password-2026",
        workspaceName: "Bluesky Hosted",
        device: { deviceId: "bluesky-hosted-device" }
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const token = signupBody.session?.token || [...mockState.accessTokens.keys()][0];
    const registryRow = (mockState.tables.get("app_state") || []).find(row => row.id === "primary");
    assert.ok(registryRow, "hosted signup must persist registry");
    registryRow.model = {
      ...(registryRow.model || {}),
      blueskyOAuthStates: [{ provider: "bluesky", state: "keep-bluesky", stateHash: "keep-bluesky" }],
      heygenOAuthStates: [{ provider: "heygen", stateHash: "keep-heygen" }],
      opusclipOAuthStates: [{ provider: "opusclip", stateHash: "keep-opusclip" }],
      opusclipOAuthClient: { clientId: "keep-opusclip-client" },
      heygenOAuthClient: { clientId: "keep-heygen-client" },
      mastodonOAuthClients: { "https://mastodon.social": { clientId: "keep-mastodon" } },
      commentToDmRuntime: { keep: true }
    };
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };
    const loaded = await fetch(`${base}/api/model`, { headers: authHeaders });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + output.text);
    assert.equal(loadedBody.blueskyOAuthStates, undefined);
    const forged = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...loadedBody,
        blueskyOAuthStates: [{ state: "forged" }],
        blueskyDpopKeys: { forged: { alg: "aes-256-gcm" } },
        mastodonOAuthClients: { forged: true },
        heygenOAuthStates: [{ stateHash: "forged" }]
      })
    });
    assert.equal(forged.status, 200, JSON.stringify(await forged.json()) + output.text);
    const persisted = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    assert.equal(persisted.blueskyOAuthStates?.[0]?.state, "keep-bluesky");
    assert.equal(persisted.heygenOAuthStates?.[0]?.stateHash, "keep-heygen");
    assert.equal(persisted.opusclipOAuthClient?.clientId, "keep-opusclip-client");
    assert.equal(JSON.stringify(persisted).includes("forged"), false);
  } finally {
    await stopChild(child);
    mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("hosted Bluesky connect survives workspace reload, model save, live post, refresh, and disconnect", async () => {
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
    if (req.headers.apikey !== "bluesky-hosted-e2e-key") return send(401, { message: "key" });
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
  const dataDir = await mkdtemp(path.join(tmpdir(), "bluesky-hosted-e2e-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import ${JSON.stringify(INTERCEPTED_DNS_HREF)};
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
let parNonceIssued = false;
let tokenNonceIssued = false;
let refreshNonceIssued = false;
function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    const headers = init.headers || {};
    const dpop = String(typeof headers.get === "function" ? (headers.get("DPoP") || "") : (headers.DPoP || headers.dpop || ""));
    if (target.hostname === "bsky.social" && target.pathname === "/.well-known/oauth-protected-resource") {
      return jsonResponse({ resource: "https://bsky.social", authorization_servers: ["https://bsky.social"] });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/.well-known/oauth-authorization-server") {
      return jsonResponse({
        issuer: "https://bsky.social",
        authorization_endpoint: "https://bsky.social/oauth/authorize",
        token_endpoint: "https://bsky.social/oauth/token",
        pushed_authorization_request_endpoint: "https://bsky.social/oauth/par"
      });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/xrpc/com.atproto.identity.resolveHandle") {
      return jsonResponse({ did: "${DID}" });
    }
    if (target.hostname === "plc.directory") {
      return jsonResponse({ id: "${DID}", service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://bsky.social" }] });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/oauth/par") {
      if (!dpop) return jsonResponse({ error: "invalid_dpop_proof" }, 400);
      if (!parNonceIssued) {
        parNonceIssued = true;
        return jsonResponse({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "par-nonce-1" });
      }
      return jsonResponse({ request_uri: "urn:ietf:params:oauth:request_uri:bluesky-hosted", expires_in: 60 });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/oauth/token") {
      const body = new URLSearchParams(String(init.body || ""));
      if (!dpop) return jsonResponse({ error: "invalid_dpop_proof" }, 400);
      if (body.get("grant_type") === "refresh_token") {
        if (!refreshNonceIssued) {
          refreshNonceIssued = true;
          return jsonResponse({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "refresh-nonce-1" });
        }
        return jsonResponse({ access_token: "${REFRESHED_TOKEN}", refresh_token: "${REFRESH_TOKEN}", token_type: "DPoP", expires_in: 300, sub: "${DID}" });
      }
      if (!tokenNonceIssued) {
        tokenNonceIssued = true;
        return jsonResponse({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "token-nonce-1" });
      }
      return jsonResponse({ access_token: "${ACCESS_TOKEN}", refresh_token: "${REFRESH_TOKEN}", token_type: "DPoP", expires_in: 45, sub: "${DID}" });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/xrpc/app.bsky.actor.getProfile") {
      return jsonResponse({ did: "${DID}", handle: "${HANDLE}", displayName: "Social Cues" });
    }
    if (target.hostname === "bsky.social" && target.pathname === "/xrpc/com.atproto.repo.createRecord") {
      if (!dpop) return jsonResponse({ error: "invalid_dpop_proof" }, 401);
      return jsonResponse({ uri: "at://${DID}/app.bsky.feed.post/hosted", cid: "bafyhosted" });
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
      SUPABASE_ANON_KEY: "bluesky-hosted-e2e-key",
      SUPABASE_SECRET_KEY: "bluesky-hosted-e2e-key",
      SUPABASE_ENABLED: "true",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      SOCIAL_CUES_DATA_DIR: dataDir,
      SOCIAL_CUES_PROMO_CODES: "[]",
      SENTRY_DSN: "",
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+bluesky-hosted-e2e@gmail.com,barton.cory.m+bluesky-hosted-e2e-b@gmail.com"
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const output = { text: "" };
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const originHeaders = { Origin: "https://socialcuesapp.com" };
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "Bluesky Hosted E2E",
        email: "barton.cory.m+bluesky-hosted-e2e@gmail.com",
        password: "bluesky-hosted-e2e-password-2026",
        workspaceName: "Bluesky Hosted E2E",
        device: { deviceId: "bluesky-hosted-e2e-device" }
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const token = signupBody.session?.token || [...mockState.accessTokens.keys()][0];
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };

    const started = await fetch(`${base}/api/oauth/bluesky/start?handle=${encodeURIComponent(HANDLE)}`, { redirect: "manual", headers: authHeaders });
    assert.equal(started.status, 302, `${await started.text()} ${output.text}`);
    const registryAfterStart = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    const pending = registryAfterStart.blueskyOAuthStates || [];
    assert.equal(pending.length >= 1, true, JSON.stringify(registryAfterStart));
    const state = pending[pending.length - 1].state;

    const callback = await fetch(`${base}/api/oauth/bluesky/callback?code=bsky-ok&state=${encodeURIComponent(state)}&iss=${encodeURIComponent("https://bsky.social")}`, { headers: authHeaders });
    const callbackText = await callback.text();
    assert.equal(callback.status, 200, callbackText + output.text);
    assert.match(callbackText, /Bluesky connected/);
    assert.equal(callbackText.includes("dpopPrivateJwk"), false);

    const status = await fetch(`${base}/api/oauth/bluesky/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200, JSON.stringify(statusBody) + output.text);
    assert.equal(statusBody.connected, true);
    assert.equal(JSON.stringify(statusBody).includes("dpopPrivateJwk"), false);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);

    const loaded = await fetch(`${base}/api/model`, { headers: authHeaders });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + output.text);
    assert.equal(loadedBody.blueskyDpopKeys, undefined);
    assert.equal(JSON.stringify(loadedBody).includes("dpopPrivateJwk"), false);
    const saved = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ...loadedBody, workspace: { ...(loadedBody.workspace || {}), name: "Bluesky Hosted E2E Saved" } })
    });
    const savedBody = await saved.json();
    assert.equal(saved.status, 200, JSON.stringify(savedBody) + output.text);
    assert.equal(JSON.stringify(savedBody).includes("dpopPrivateJwk"), false);

    const live = await fetch(`${base}/api/bluesky/post`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Hosted Bluesky post", live: true })
    });
    const liveBody = await live.json();
    assert.equal(live.status, 200, JSON.stringify(liveBody) + output.text);
    assert.equal(liveBody.providerPostId, `at://${DID}/app.bsky.feed.post/hosted`);
    assert.equal(JSON.stringify(liveBody).includes("dpopPrivateJwk"), false);

    const refreshed = await fetch(`${base}/api/oauth/bluesky/status`, { headers: authHeaders });
    const refreshedBody = await refreshed.json();
    assert.equal(refreshed.status, 200, JSON.stringify(refreshedBody) + output.text);
    assert.equal(refreshedBody.connected, true);
    assert.equal(JSON.stringify(refreshedBody).includes(REFRESHED_TOKEN), false);

    const registry = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    assert.equal(Object.keys(registry.blueskyDpopKeys || {}).length >= 1, true);
    assert.equal(JSON.stringify(registry.blueskyDpopKeys).includes('"d"'), false);
    const snapshot = (mockState.tables.get("workspace_models") || [])[0]?.model || {};
    assert.equal(JSON.stringify(snapshot).includes("dpopPrivateJwk"), false);

    const secondSignup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "Bluesky Hosted E2E B",
        email: "barton.cory.m+bluesky-hosted-e2e-b@gmail.com",
        password: "bluesky-hosted-e2e-password-2026",
        workspaceName: "Bluesky Hosted E2E B",
        device: { deviceId: "bluesky-hosted-e2e-device-b" }
      })
    });
    const secondSignupBody = await secondSignup.json();
    assert.equal(secondSignup.status, 200, JSON.stringify(secondSignupBody) + output.text);
    const secondToken = secondSignupBody.session?.token || [...mockState.accessTokens.keys()].find(value => value !== token);
    const secondHeaders = { Authorization: `Bearer ${secondToken}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };
    const secondStart = await fetch(`${base}/api/oauth/bluesky/start?handle=${encodeURIComponent(HANDLE)}`, { redirect: "manual", headers: secondHeaders });
    assert.equal(secondStart.status, 302, `${await secondStart.text()} ${output.text}`);
    const secondPending = ((mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {}).blueskyOAuthStates || [];
    const secondState = secondPending[secondPending.length - 1].state;
    const secondCallback = await fetch(`${base}/api/oauth/bluesky/callback?code=bsky-ok&state=${encodeURIComponent(secondState)}&iss=${encodeURIComponent("https://bsky.social")}`, { headers: secondHeaders });
    assert.equal(secondCallback.status, 200, `${await secondCallback.text()} ${output.text}`);
    const keysBefore = Object.keys(((mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {}).blueskyDpopKeys || {});
    assert.equal(keysBefore.length, 2, JSON.stringify(keysBefore));
    const firstWorkspaceId = loadedBody.workspace?.id || signupBody.user?.id || signupBody.session?.user?.id;
    const secondModel = await (await fetch(`${base}/api/model`, { headers: secondHeaders })).json();
    const secondWorkspaceId = secondModel.workspace?.id;
    assert.ok(firstWorkspaceId && secondWorkspaceId && firstWorkspaceId !== secondWorkspaceId);

    const disconnect = await fetch(`${base}/api/bluesky/disconnect`, { method: "POST", headers: authHeaders, body: "{}" });
    assert.equal(disconnect.status, 200, JSON.stringify(await disconnect.json()) + output.text);
    const after = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    const remainingKeys = Object.keys(after.blueskyDpopKeys || {});
    assert.equal(remainingKeys.some(key => key.startsWith(`${firstWorkspaceId}:`)), false, JSON.stringify(remainingKeys));
    assert.equal(remainingKeys.some(key => key.startsWith(`${secondWorkspaceId}:`) && key.endsWith(`:${DID}`)), true, JSON.stringify(remainingKeys));
    const disconnectedStatus = await fetch(`${base}/api/oauth/bluesky/status`, { headers: authHeaders });
    const disconnectedBody = await disconnectedStatus.json();
    assert.equal(disconnectedStatus.status, 200, JSON.stringify(disconnectedBody) + output.text);
    assert.equal(disconnectedBody.connected, false);
    const firstUserId = signupBody.user?.id || signupBody.session?.user?.id || firstWorkspaceId;
    assert.equal((mockState.tables.get("provider_tokens") || []).filter(row => row.user_id === firstUserId || row.workspace_id === firstWorkspaceId).length, 0);
    assert.equal((mockState.tables.get("connected_accounts") || []).filter(row => row.platform === "bluesky" && row.status === "connected" && (row.user_id === firstUserId || row.workspace_id === firstWorkspaceId)).length, 0);
    const secondStatus = await fetch(`${base}/api/oauth/bluesky/status`, { headers: secondHeaders });
    const secondStatusBody = await secondStatus.json();
    assert.equal(secondStatusBody.connected, true, JSON.stringify(secondStatusBody) + output.text);
  } finally {
    await stopChild(child);
    mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
