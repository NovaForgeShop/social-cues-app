// HeyGen OAuth security checks. Runs the real Social Cues server with a fake HeyGen MCP OAuth API.
// Does not call HeyGen or any other outside service.
// Run from the repository root: node --test heygen-oauth.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const serverSource = await readFile(new URL("./server.mjs", import.meta.url), "utf8");
const CANONICAL_CALLBACK = "https://heygen-dashboard.example.test/api/oauth/heygen/callback";
const ENCRYPTION_KEY = "heygen-oauth-test-encryption-key";
const SESSION_SECRET = "heygen-oauth-test-session-secret";
const CLIENT_ID = "heygen-client-r48";
const CLIENT_SECRET = "heygen-client-secret-r48";
const ACCESS_TOKEN = "synthetic-heygen-access-ok";
const REFRESH_TOKEN = "synthetic-heygen-refresh-ok";
const SOON_TOKEN = "synthetic-heygen-access-soon";
const SOON_REFRESH = "synthetic-heygen-refresh-soon";
const REFRESHED_TOKEN = "synthetic-heygen-access-rotated";
const ROTATED_REFRESH = "synthetic-heygen-refresh-rotated";
const KEPT_ACCESS = "synthetic-heygen-access-kept";
const SAVE_FAIL_TOKEN = "synthetic-heygen-access-save-fail";
const ACCOUNT_ID = "heygen-user-1001";
const SOON_SECONDS = 120;
const HOUR_SECONDS = 3600;

function block(source, start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.ok(startAt >= 0 && endAt > startAt, `source block not found: ${start}`);
  return source.slice(startAt, endAt);
}

function secondsUntil(iso) {
  return (Date.parse(iso) - Date.now()) / 1000;
}

function decryptCredential(record, keyMaterial = ENCRYPTION_KEY) {
  const key = crypto.createHash("sha256").update(keyMaterial).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(record.tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(record.value, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

function walkRecords(document, predicate) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (predicate(value)) found.push(value);
    for (const child of Object.values(value)) walk(child);
  };
  walk(document);
  return found;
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
    if (/^(?:META|FACEBOOK|INSTAGRAM|THREADS|X_|TWITTER|TIKTOK|PINTEREST|CANVA|SHOPIFY|ETSY|LINKEDIN|PATREON|TWITCH|GOOGLE|YOUTUBE|DISCORD|HEYGEN|MANYCHAT|ELEVENLABS|REDDIT|OPENAI|STRIPE|SUPABASE|SENTRY|VERCEL|VAPID|RESEND)_/i.test(name)
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "HEYGEN_OAUTH_MOCK_LOG", "HEYGEN_OAUTH_MOCK_MODE", "HEYGEN_OAUTH_TEST_SAVE_FAILURE"].includes(name)) {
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
      // The listener is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start\n${output()}`);
}

test("HeyGen redirect URI is canonical, state is owner-bound, and PKCE stays server-side", () => {
  const redirect = block(serverSource, "function heygenRedirectUri()", "function twitchRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(heygenPublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/heygen\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  assert.match(serverSource, /const heygenPublicAppUrl = \(process\.env\.HEYGEN_PUBLIC_APP_URL \|\| publicAppUrl\)/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/heygen/start"', 'url.pathname === "/api/oauth/heygen/callback"');
  assert.match(start, /if \(!context\.ok\) return json\(res, context\.status/);
  assert.ok(start.indexOf("if (!context.ok)") < start.indexOf("heygenPersistenceForContext"));
  assert.match(start, /escapeHtml\(heygenSecurityWarning\(\) \|\| ""\)/);
  assert.match(start, /escapeHtml\(heygenRedirectUri\(\)\)/);
  assert.match(start, /model: context\.sharedModel/);
  assert.match(start, /sharedModel: context\.sharedModel/);
  assert.doesNotMatch(start, /saveModelForUser\(context\.model/);
  assert.doesNotMatch(start, /saveModel\(context\.model\)/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const issuer = block(serverSource, "async function issueHeyGenOAuth(", "function heygenTokenRefreshSkewMs(");
  assert.match(issuer, /const sharedModel = context\.sharedModel \|\| context\.model/);
  assert.match(issuer, /createOAuthState\(sharedModel, "heygen"/);
  assert.match(issuer, /sharedModel\.heygenOAuthStates/);
  assert.match(issuer, /await saveModel\(sharedModel\)/);
  assert.doesNotMatch(issuer, /saveModelForUser\(context\.model/);
  assert.doesNotMatch(issuer, /saveModel\(context\.model\)/);
  const connect = block(serverSource, 'provider === "heygen"', "Unknown OAuth provider.");
  assert.match(connect, /if \(!session\?\.user\) return json\(res, 401/);
  assert.match(connect, /opaque: true/);
  assert.match(connect, /codeVerifier: verifier/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/heygen/callback"', 'url.pathname === "/api/heygen/refresh"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /if \(providerError \|\| !code \|\| !stateCheck\.record\?\.codeVerifier\)/);
  assert.match(callback, /consumeOAuthState\(context\.sharedModel, "heygen"/);
  assert.match(callback, /await saveModel\(context\.sharedModel\)/);
  assert.doesNotMatch(callback, /saveModel\(context\.model\)/);
  assert.match(callback, /oauthCancelledBody\("HeyGen"/);
  assert.match(callback, /oauthStateRejectedBody\("HeyGen"/);
  assert.match(callback, /ledger: durable \? undefined : context\.model\.heygenOAuthStates/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"HeyGen\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"HeyGen\""));
  assert.ok(callback.indexOf("await saveModel(context.sharedModel)") < callback.indexOf("No HeyGen code received"));
  assert.ok(callback.indexOf("await saveModel(context.sharedModel)") < callback.indexOf("HeyGen connection unavailable"));
  const refresh = block(serverSource, "async function refreshHeyGenAccount(", "async function usableHeyGenAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.match(refresh, /heygenOAuthClient\.refresh/);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /restoreHeyGenAccountSnapshot\(account, previous\)/);
  assert.ok(refresh.indexOf("HeyGen token refresh returned an unusable expiry") < refresh.indexOf("account.credential = storedAccess"));
  assert.match(serverSource, /heygen: refreshHeyGenAccount/);
  assert.match(serverSource, /supportedRefreshPlatforms = new Set\(\[[^\]]*"heygen"/);
  assert.match(serverSource, /platform === "heygen"\) account\.refreshError = error\.message/);
  const failure = block(serverSource, "async function noteHeyGenRefreshFailure(", "async function refreshHeyGenAccount(");
  assert.match(failure, /account\.needsReconnect = true/);
  assert.match(failure, /account\.refreshError = message/);
});

test("logged-out HeyGen start makes no provider request and refuses a non-canonical host", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "heygen-oauth-missing-"));
  const mockLog = path.join(dataDir, "heygen-mock.ndjson");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.HEYGEN_OAUTH_MOCK_LOG || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (logPath) await appendFile(logPath, JSON.stringify({ method: init.method || "GET", path: target.pathname }) + "\\n");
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
      HEYGEN_PUBLIC_APP_URL: "https://heygen-dashboard.example.test",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      HEYGEN_OAUTH_MOCK_LOG: mockLog
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const hostileHeaders = {
    host: "attacker.example",
    "x-forwarded-host": "attacker.example",
    "x-forwarded-proto": "https"
  };
  try {
    await waitForServer(base, child, () => output.text);
    for (const route of ["/api/oauth/heygen/start", "/api/oauth/connect-url?provider=heygen"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const text = await start.text();
      assert.equal(start.status, 401, `${route} ${text}`);
      assert.equal(start.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes("heygen.com"), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
    }
    const calls = await readFile(mockLog, "utf8").catch(() => "");
    assert.equal(calls.trim(), "");
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "HeyGen Setup Owner",
        email: `barton.cory.m+heygen-missing-${Date.now()}@gmail.com`,
        password: "heygen-oauth-password-2026",
        workspaceName: "HeyGen Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/heygen/start`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 409, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /domain approval and client registration/);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("heygen.com"), false);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=heygen`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409, JSON.stringify(connectBody));
    assert.equal(connectBody.url, undefined);
    assert.equal(JSON.stringify(connectBody).includes("heygen.com"), false);
    assert.equal(JSON.stringify(connectBody).includes("attacker.example"), false);
    const callsAfter = await readFile(mockLog, "utf8").catch(() => "");
    assert.equal(callsAfter.trim(), "");
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("HeyGen callback, refresh, malformed replies, and canceled state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "heygen-oauth-"));
  const mockLog = path.join(dataDir, "heygen-mock.ndjson");
  const mockMode = path.join(dataDir, "heygen-mock-mode.txt");
  const saveFailure = path.join(dataDir, "heygen-save-failure.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "rotate\n");
  await writeFile(saveFailure, "0\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.HEYGEN_OAUTH_MOCK_LOG || "";
const modePath = process.env.HEYGEN_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const accountId = ${JSON.stringify(ACCOUNT_ID)};
const clientSecret = ${JSON.stringify(CLIENT_SECRET)};

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function tokenBody(accessToken, refreshToken, expiresIn) {
  const body = { access_token: accessToken, expires_in: expiresIn, token_type: "Bearer", scope: "mcp:tools" };
  if (refreshToken) body.refresh_token = refreshToken;
  return body;
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (!["http:", "https:"].includes(target.protocol) || loopback.has(target.hostname)) return originalFetch(input, init);
  if (!target.hostname.endsWith("heygen.com")) throw new Error("External HTTP request blocked: " + target.hostname);
  const bodyText = String(init.body || "");
  const params = bodyText && !bodyText.startsWith("{") ? new URLSearchParams(bodyText) : null;
  const authorization = String(init.headers?.Authorization || init.headers?.authorization || "");
  await record({
    method: init.method || "GET",
    path: target.pathname,
    grantType: params?.get("grant_type") || "",
    redirectUri: params?.get("redirect_uri") || "",
    code: params?.get("code") || "",
    codeVerifier: params?.get("code_verifier") || "",
    secretInBody: bodyText.includes(clientSecret),
    secretInUrl: target.href.includes(clientSecret),
    authorization: authorization.startsWith("Basic ") ? "Basic" : ""
  });
  if (target.pathname.includes("oauth-protected-resource")) {
    return jsonResponse({
      resource: "https://mcp.heygen.com/mcp/v1/",
      authorization_servers: ["https://auth.heygen.com"]
    });
  }
  if (target.pathname.includes("oauth-authorization-server")) {
    return jsonResponse({
      issuer: "https://auth.heygen.com",
      authorization_endpoint: "https://auth.heygen.com/oauth/authorize",
      token_endpoint: "https://auth.heygen.com/oauth/token",
      registration_endpoint: "https://auth.heygen.com/oauth/register",
      revocation_endpoint: "https://auth.heygen.com/oauth/revoke",
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools"],
      token_endpoint_auth_methods_supported: ["client_secret_basic"]
    });
  }
  if (target.pathname === "/oauth/token") {
    const mode = (await readFile(modePath, "utf8").catch(() => "rotate")).trim();
    const grant = params?.get("grant_type") || "";
    const code = params?.get("code") || "";
    if (grant === "refresh_token") {
      if (mode === "fail") return jsonResponse({ error: "invalid_grant", error_description: "HeyGen refresh rejected by synthetic provider" }, 400);
      if (mode === "malformed") return jsonResponse("not-json");
      if (mode === "html") return new Response("<html><script>alert(1)</script></html>", { status: 200, headers: { "content-type": "text/html" } });
      if (mode === "empty") return new Response("", { status: 200, headers: { "content-type": "application/json" } });
      if (mode === "bad-expiry") return jsonResponse(tokenBody("synthetic-heygen-access-bad-expiry", "synthetic-heygen-refresh-bad", 10));
      if (mode === "keep-refresh") return jsonResponse(tokenBody(${JSON.stringify(KEPT_ACCESS)}, "", ${HOUR_SECONDS}));
      if (mode === "save-fail") return jsonResponse(tokenBody(${JSON.stringify(SAVE_FAIL_TOKEN)}, "synthetic-heygen-refresh-save-fail", ${HOUR_SECONDS}));
      return jsonResponse(tokenBody(${JSON.stringify(REFRESHED_TOKEN)}, ${JSON.stringify(ROTATED_REFRESH)}, ${HOUR_SECONDS}));
    }
    if (code === "heygen-null") return jsonResponse(null);
    if (code === "heygen-empty") return new Response("", { status: 200 });
    if (code === "heygen-html") return new Response("<html><script>alert(1)</script></html>", { status: 200, headers: { "content-type": "text/html" } });
    if (code === "heygen-no-token") return jsonResponse({ token_type: "Bearer", expires_in: ${HOUR_SECONDS} });
    if (code === "heygen-bad-expiry") return jsonResponse({ access_token: "synthetic-heygen-access-bad-expiry", token_type: "Bearer", expires_in: "nope" });
    if (code === "heygen-zero-expiry") return jsonResponse({ access_token: "synthetic-heygen-access-zero", token_type: "Bearer", expires_in: 0 });
    if (code === "heygen-huge-expiry") return jsonResponse({ access_token: "synthetic-heygen-access-huge", token_type: "Bearer", expires_in: ${30 * 24 * 60 * 60 + 1} });
    if (code === "heygen-html-error") return jsonResponse({ error: "invalid_grant", error_description: "<script>alert(1)</script>" }, 400);
    if (code === "heygen-soon") return jsonResponse(tokenBody(${JSON.stringify(SOON_TOKEN)}, ${JSON.stringify(SOON_REFRESH)}, ${SOON_SECONDS}));
    return jsonResponse(tokenBody(${JSON.stringify(ACCESS_TOKEN)}, ${JSON.stringify(REFRESH_TOKEN)}, ${HOUR_SECONDS}));
  }
  if (target.pathname.startsWith("/mcp/")) {
    const message = bodyText ? JSON.parse(bodyText) : {};
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (message.method === "initialize") {
      return jsonResponse({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {} } });
    }
    if (message.method === "tools/list") {
      return jsonResponse({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "get_current_user" }, { name: "create_video_agent" }] } });
    }
    if (message.method === "tools/call") {
      return jsonResponse({
        jsonrpc: "2.0",
        id: message.id,
        result: { structuredContent: { id: accountId, display_name: "Social Cues", plan: "Creator", credits: { available: true, remaining: 12 } } }
      });
    }
    return jsonResponse({ jsonrpc: "2.0", id: message.id, error: { message: "unexpected" } }, 400);
  }
  throw new Error("Unexpected HeyGen URL " + target.href);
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
      HEYGEN_PUBLIC_APP_URL: "https://heygen-dashboard.example.test",
      HEYGEN_DOMAIN_WHITELISTED: "true",
      HEYGEN_OAUTH_CLIENT_ID: CLIENT_ID,
      HEYGEN_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      HEYGEN_OAUTH_MOCK_LOG: mockLog,
      HEYGEN_OAUTH_MOCK_MODE: mockMode,
      HEYGEN_OAUTH_TEST_SAVE_FAILURE: saveFailure
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const hostileHeaders = {
    host: "attacker.example",
    "x-forwarded-host": "attacker.example",
    "x-forwarded-proto": "https"
  };
  try {
    await waitForServer(base, child, () => output.text);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...hostileHeaders },
      body: JSON.stringify({
        name: "HeyGen Owner",
        email: `barton.cory.m+heygen-oauth-${Date.now()}@gmail.com`,
        password: "heygen-oauth-password-2026",
        workspaceName: "HeyGen Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const ownerId = signupBody.user?.id || signupBody.session?.user?.id;
    assert.ok(ownerId);
    const authHeaders = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const otherSignup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "HeyGen Other",
        email: `barton.cory.m+heygen-other-${Date.now()}@gmail.com`,
        password: "heygen-oauth-password-2026",
        workspaceName: "HeyGen Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session.token}` };

    async function readCalls() {
      const text = await readFile(mockLog, "utf8").catch(() => "");
      return text.split("\n").filter(Boolean).map(line => JSON.parse(line));
    }
    async function readDocument() {
      return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
    }
    async function storedAccount() {
      const document = await readDocument();
      return walkRecords(document, value => value.platform === "heygen" && value.oauthProvider === "heygen" && value.providerAccountId === ACCOUNT_ID).at(-1) || null;
    }

    async function startHeyGen(route = "/api/oauth/heygen/start") {
      const callsBefore = (await readCalls()).length;
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      const isConnect = route.includes("connect-url");
      const bodyText = await start.text();
      assert.equal(start.status, isConnect ? 200 : 302, bodyText);
      const location = new URL(isConnect ? JSON.parse(bodyText).url : start.headers.get("location"));
      assert.equal(location.origin, "https://auth.heygen.com");
      assert.equal(location.pathname, "/oauth/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      assert.equal(location.searchParams.get("resource"), "https://mcp.heygen.com/mcp/v1/");
      assert.equal(location.href.includes(CLIENT_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.equal(state.includes(ownerId), false);
      assert.equal(state.includes(CLIENT_SECRET), false);
      const document = await readDocument();
      const record = walkRecords(document, value => value.provider === "heygen" && value.state === state && value.codeVerifier)[0];
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.redirectUri, CANONICAL_CALLBACK);
      assert.ok(record?.codeVerifier);
      assert.equal(state.includes(record.codeVerifier), false);
      assert.equal(location.href.includes(record.codeVerifier), false);
      assert.equal(location.searchParams.get("code_challenge"), crypto.createHash("sha256").update(record.codeVerifier).digest("base64url"));
      const cookie = start.headers.get("set-cookie") || "";
      assert.equal(cookie.includes(record.codeVerifier), false);
      const events = walkRecords(document, value => value.type === "oauth-event" && value.provider === "heygen");
      assert.equal(JSON.stringify(events).includes(record.codeVerifier), false);
      assert.equal(output.text.includes(record.codeVerifier), false);
      const discovery = (await readCalls()).slice(callsBefore);
      assert.equal(discovery.some(call => String(call.path).includes("/oauth/register")), false);
      assert.ok(discovery.some(call => String(call.path).includes("oauth-protected-resource")));
      assert.ok(discovery.some(call => String(call.path).includes("oauth-authorization-server")));
      return { state, verifier: record.codeVerifier };
    }

    async function finishHeyGen(code, state, headers = authHeaders) {
      const query = code ? `code=${encodeURIComponent(code)}&` : "";
      return fetch(`${base}/api/oauth/heygen/callback?${query}state=${encodeURIComponent(state)}`, { headers });
    }

    const connectStart = await startHeyGen("/api/oauth/connect-url?provider=heygen");
    const beforeDirect = await readDocument();
    beforeDirect.shared.authPromoClaims = [{ id: "promo-start-keep", code: "STARTKEEP", email: "start@example.com" }];
    beforeDirect.shared.heygenOAuthStates = Array.isArray(beforeDirect.shared.heygenOAuthStates) ? beforeDirect.shared.heygenOAuthStates : [];
    beforeDirect.shared.heygenOAuthStates.push({
      provider: "heygen",
      stateHash: "start-ledger-keep",
      actorId: "other-user",
      expiresAt: Date.now() + 10 * 60 * 1000
    });
    beforeDirect.shared.billing = beforeDirect.shared.billing || {};
    beforeDirect.shared.billing.paidEmails = [{ email: "start-paid@example.com", active: true }];
    beforeDirect.shared.billing.webhookEvents = [{ id: "wh-start-keep" }];
    beforeDirect.shared.billing.stripeEvents = [{ id: "st-start-keep" }];
    beforeDirect.shared.billing.lastStripeCheckout = { id: "cs-start-keep" };
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(beforeDirect));
    const directStart = await startHeyGen();
    assert.notEqual(connectStart.state, directStart.state);
    const afterDirect = await readDocument();
    assert.deepEqual(afterDirect.shared.authPromoClaims, [{ id: "promo-start-keep", code: "STARTKEEP", email: "start@example.com" }]);
    assert.equal(afterDirect.shared.heygenOAuthStates.some(item => item.stateHash === "start-ledger-keep"), true);
    assert.deepEqual(afterDirect.shared.billing.paidEmails, [{ email: "start-paid@example.com", active: true }]);
    assert.deepEqual(afterDirect.shared.billing.webhookEvents, [{ id: "wh-start-keep" }]);
    assert.deepEqual(afterDirect.shared.billing.stripeEvents, [{ id: "st-start-keep" }]);
    assert.deepEqual(afterDirect.shared.billing.lastStripeCheckout, { id: "cs-start-keep" });

    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishHeyGen("heygen-ok", directStart.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /HeyGen connected/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(CLIENT_SECRET), false);
    assert.equal(okText.includes("<script>alert"), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    const tokenCall = okCalls.find(call => call.path === "/oauth/token" && call.grantType === "authorization_code");
    assert.ok(tokenCall);
    assert.equal(tokenCall.redirectUri, CANONICAL_CALLBACK);
    assert.equal(tokenCall.code, "heygen-ok");
    assert.equal(tokenCall.codeVerifier, directStart.verifier);
    assert.equal(tokenCall.secretInBody, false);
    assert.equal(tokenCall.secretInUrl, false);
    assert.equal(tokenCall.authorization, "Basic");
    assert.equal(okCalls.some(call => String(call.path).includes("/oauth/register")), false);
    const stored = await storedAccount();
    assert.equal(stored.providerAccountId, ACCOUNT_ID);
    assert.equal(stored.status, "connected");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.equal(stored.profile?.oauthMetadata?.registrationEndpoint, "https://auth.heygen.com/oauth/register");
    assert.ok(secondsUntil(stored.tokenExpiresAt) > HOUR_SECONDS - 120 && secondsUntil(stored.tokenExpiresAt) < HOUR_SECONDS + 30, stored.tokenExpiresAt);
    assert.equal(JSON.stringify(await readDocument()).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(await readDocument()).includes(CLIENT_SECRET), false);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishHeyGen("heygen-ok", directStart.state);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const loggedOutStart = await startHeyGen();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOut = await finishHeyGen("heygen-ok", loggedOutStart.state, hostileHeaders);
    const loggedOutText = await loggedOut.text();
    assert.equal(loggedOut.status, 401, loggedOutText);
    assert.equal(loggedOutText.includes("heygen.com"), false);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishHeyGen("heygen-ok", loggedOutStart.state);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /HeyGen connected/);

    const wrongOwnerStart = await startHeyGen();
    const wrongOwner = await finishHeyGen("heygen-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length > callsBeforeLoggedOut, true);
    const wrongOwnerCalls = (await readCalls()).slice(callsBeforeLoggedOut);
    assert.equal(wrongOwnerCalls.some(call => call.grantType === "authorization_code" && call.code === "heygen-ok" && call.codeVerifier === wrongOwnerStart.verifier), false);

    const cancelled = await startHeyGen();
    const sharedBeforeCancel = await readDocument();
    sharedBeforeCancel.shared.authPromoClaims = [{ id: "promo-keep", code: "KEEPME", email: "keep@example.com" }];
    sharedBeforeCancel.shared.heygenOAuthStates = Array.isArray(sharedBeforeCancel.shared.heygenOAuthStates) ? sharedBeforeCancel.shared.heygenOAuthStates : [];
    sharedBeforeCancel.shared.heygenOAuthStates.push({ provider: "heygen", stateHash: "shared-ledger-keep", actorId: "other-user" });
    sharedBeforeCancel.shared.billing = sharedBeforeCancel.shared.billing || {};
    sharedBeforeCancel.shared.billing.paidEmails = [{ email: "paid@example.com", active: true }];
    sharedBeforeCancel.shared.billing.webhookEvents = [{ id: "wh-keep" }];
    sharedBeforeCancel.shared.billing.stripeEvents = [{ id: "st-keep" }];
    sharedBeforeCancel.shared.billing.lastStripeCheckout = { id: "cs-keep" };
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(sharedBeforeCancel));
    const cancelledResponse = await fetch(`${base}/api/oauth/heygen/callback?error=access_denied&error_description=${encodeURIComponent("<script>alert(1)</script>")}&state=${encodeURIComponent(cancelled.state)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /HeyGen wasn(?:'|&#39;)t connected/);
    assert.equal(cancelledText.includes("<script>"), false);
    assert.equal(cancelledText.includes("<script>"), false);
    const sharedAfterCancel = await readDocument();
    assert.deepEqual(sharedAfterCancel.shared.authPromoClaims, [{ id: "promo-keep", code: "KEEPME", email: "keep@example.com" }]);
    assert.equal(sharedAfterCancel.shared.heygenOAuthStates.some(item => item.stateHash === "shared-ledger-keep"), true);
    assert.deepEqual(sharedAfterCancel.shared.billing.paidEmails, [{ email: "paid@example.com", active: true }]);
    assert.deepEqual(sharedAfterCancel.shared.billing.webhookEvents, [{ id: "wh-keep" }]);
    assert.deepEqual(sharedAfterCancel.shared.billing.stripeEvents, [{ id: "st-keep" }]);
    assert.deepEqual(sharedAfterCancel.shared.billing.lastStripeCheckout, { id: "cs-keep" });
    const cancelledRecords = walkRecords(sharedAfterCancel, value => value.state === cancelled.state);
    assert.equal(cancelledRecords.some(item => item.codeVerifier), false);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishHeyGen("heygen-ok", cancelled.state);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const missingCode = await startHeyGen();
    const missingCodeResponse = await finishHeyGen("", missingCode.state);
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No HeyGen code received/);
    const missingReplay = await finishHeyGen("heygen-ok", missingCode.state);
    assert.equal(missingReplay.status, 400);
    assert.match(await missingReplay.text(), /already used/);

    const missingVerifier = await startHeyGen();
    const missingDocument = await readDocument();
    const missingRecord = walkRecords(missingDocument, value => value.provider === "heygen" && value.state === missingVerifier.state)[0];
    assert.ok(missingRecord?.codeVerifier);
    delete missingRecord.codeVerifier;
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(missingDocument));
    const callsBeforeMissingVerifier = (await readCalls()).length;
    const missingVerifierResponse = await finishHeyGen("heygen-ok", missingVerifier.state);
    const missingVerifierText = await missingVerifierResponse.text();
    assert.equal(missingVerifierResponse.status, 400, missingVerifierText);
    assert.match(missingVerifierText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callsBeforeMissingVerifier);
    const missingVerifierReplay = await finishHeyGen("heygen-ok", missingVerifier.state);
    assert.equal(missingVerifierReplay.status, 400);
    assert.match(await missingVerifierReplay.text(), /already used/);

    for (const [code, pattern] of [
      ["heygen-null", /invalid OAuth response|unusable response|unavailable/],
      ["heygen-empty", /invalid OAuth response|unusable response|unavailable/],
      ["heygen-html", /invalid OAuth response|unusable response|unavailable/],
      ["heygen-no-token", /did not return an access token|unavailable/],
      ["heygen-bad-expiry", /wasn't connected|unavailable|unusable expiry/],
      ["heygen-zero-expiry", /wasn't connected|unavailable|unusable expiry/],
      ["heygen-huge-expiry", /wasn't connected|unavailable|unusable expiry/],
      ["heygen-html-error", /did not accept the authorization grant|unavailable|wasn't connected/]
    ]) {
      const attempt = await startHeyGen();
      const response = await finishHeyGen(code, attempt.state);
      const text = await response.text();
      assert.equal(response.status >= 400, true, `${code} status ${response.status}`);
      assert.match(text, pattern, `${code}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</p>"))}`);
      assert.equal(text.includes("<script>"), false, text);
      assert.equal(text.includes(CLIENT_SECRET), false);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of ["synthetic-heygen-access-bad-expiry", "synthetic-heygen-access-zero", "synthetic-heygen-access-huge", CLIENT_SECRET]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    const soon = await startHeyGen();
    const soonCallback = await finishHeyGen("heygen-soon", soon.state);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /HeyGen connected/);
    const soonAccount = await storedAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(secondsUntil(soonAccount.tokenExpiresAt) > 60 && secondsUntil(soonAccount.tokenExpiresAt) < 180, soonAccount.tokenExpiresAt);

    await writeFile(mockMode, "rotate\n");
    const rotated = await fetch(`${base}/api/oauth/heygen/status`, { headers: authHeaders });
    const rotatedBody = await rotated.json();
    assert.equal(rotated.status, 200, JSON.stringify(rotatedBody));
    assert.equal(rotatedBody.connectionState, "connected");
    assert.equal(JSON.stringify(rotatedBody).includes(REFRESHED_TOKEN), false);
    assert.equal(JSON.stringify(rotatedBody).includes(CLIENT_SECRET), false);
    const rotateCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(rotateCalls.length, 1);
    assert.equal(rotateCalls[0].authorization, "Basic");
    assert.equal(rotateCalls[0].secretInBody, false);
    assert.equal(rotateCalls[0].secretInUrl, false);
    const rotatedAccount = await storedAccount();
    assert.equal(decryptCredential(rotatedAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(rotatedAccount.refreshCredential), ROTATED_REFRESH);
    assert.equal(rotatedAccount.needsReconnect, undefined);
    assert.equal(rotatedAccount.status, "connected");

    await writeFile(mockMode, "keep-refresh\n");
    const keptDocument = await readDocument();
    const keptRecord = walkRecords(keptDocument, value => value.platform === "heygen" && value.providerAccountId === ACCOUNT_ID).at(-1);
    keptRecord.tokenExpiresAt = new Date(Date.now() + 90 * 1000).toISOString();
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(keptDocument));
    const kept = await fetch(`${base}/api/oauth/heygen/status`, { headers: authHeaders });
    assert.equal(kept.status, 200, await kept.text());
    const keptAccount = await storedAccount();
    assert.equal(decryptCredential(keptAccount.credential), KEPT_ACCESS);
    assert.equal(decryptCredential(keptAccount.refreshCredential), ROTATED_REFRESH);
    assert.equal(keptAccount.needsReconnect, undefined);

    const stableAccess = decryptCredential(keptAccount.credential);
    const stableRefresh = decryptCredential(keptAccount.refreshCredential);
    async function expireStoredToken() {
      const document = await readDocument();
      const record = walkRecords(document, value => value.platform === "heygen" && value.providerAccountId === ACCOUNT_ID).at(-1);
      record.tokenExpiresAt = new Date(Date.now() + 90 * 1000).toISOString();
      record.status = "connected";
      delete record.needsReconnect;
      delete record.refreshError;
      delete record.lastTokenError;
      await writeFile(path.join(dataDir, "model.json"), JSON.stringify(document));
    }

    await writeFile(mockMode, "fail\n");
    await expireStoredToken();
    const failed = await fetch(`${base}/api/oauth/heygen/status`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.equal(failedBody.connectionState, "needs-reconnect");
    assert.equal(child.exitCode, null, output.text);
    const failedAccount = await storedAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), stableRefresh);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.refreshError || failedAccount.lastTokenError || "", /did not accept the authorization grant|unavailable/);
    assert.notEqual(failedAccount.status, "connected");

    for (const mode of ["malformed", "html", "empty", "bad-expiry"]) {
      await writeFile(mockMode, `${mode}\n`);
      await expireStoredToken();
      const response = await fetch(`${base}/api/oauth/heygen/status`, { headers: authHeaders });
      assert.equal(response.status, 200, await response.text());
      assert.equal(child.exitCode, null, `${mode} crashed the server\n${output.text}`);
      const account = await storedAccount();
      assert.equal(decryptCredential(account.credential), stableAccess, mode);
      assert.equal(decryptCredential(account.refreshCredential), stableRefresh, mode);
      assert.equal(account.needsReconnect, true, mode);
    }

    await writeFile(mockMode, "save-fail\n");
    await writeFile(saveFailure, "1\n");
    await expireStoredToken();
    const saveFailed = await fetch(`${base}/api/oauth/heygen/status`, { headers: authHeaders });
    const saveFailedBody = await saveFailed.json();
    assert.equal(saveFailed.status, 200, JSON.stringify(saveFailedBody));
    assert.equal(saveFailedBody.connectionState, "needs-reconnect");
    assert.match(saveFailedBody.refreshError || "", /could not be saved/);
    assert.equal(child.exitCode, null, output.text);
    const savedAccount = await storedAccount();
    assert.equal(decryptCredential(savedAccount.credential), stableAccess);
    assert.equal(decryptCredential(savedAccount.refreshCredential), stableRefresh);
    assert.equal(savedAccount.needsReconnect, true);
    assert.equal(JSON.stringify(await readDocument()).includes(SAVE_FAIL_TOKEN), false);
    assert.equal(JSON.stringify(await readDocument()).includes(CLIENT_SECRET), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
