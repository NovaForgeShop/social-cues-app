// Twitch OAuth checks. Runs the real Social Cues server with a fake Twitch API.
// Does not call Twitch or any other outside service.
// Run from the repository root: node --test twitch-oauth.contract.test.mjs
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
const CANONICAL_TWITCH_CALLBACK = "https://twitch-dashboard.example.test/api/oauth/twitch/callback";
const ENCRYPTION_KEY = "twitch-oauth-test-encryption-key";
const SESSION_SECRET = "twitch-oauth-test-session-secret";
const CLIENT_ID = "tw-oauth-test-client-id";
const CLIENT_SECRET = "tw-oauth-test-client-secret";
const ACCESS_TOKEN = "synthetic-tw-access-ok";
const REFRESH_TOKEN = "synthetic-tw-refresh-ok";
const SOON_TOKEN = "synthetic-tw-access-soon";
const SOON_REFRESH = "synthetic-tw-refresh-soon";
const REFRESHED_TOKEN = "synthetic-tw-access-refreshed";
const USER_ID = "123456789";
const FOUR_HOURS = 4 * 60 * 60;
const SOON_SECONDS = 120;
const HUGE_SECONDS = 90 * 24 * 60 * 60 + 1;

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

function twitchAccounts(document) {
  return walkRecords(document, value => value.platform === "twitch" && value.oauthProvider === "twitch" && value.providerAccountId);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "TWITCH_OAUTH_MOCK_LOG", "TWITCH_OAUTH_MOCK_MODE"].includes(name)) {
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

test("Twitch redirect URI is canonical, state is owner-bound, and the confidential grant does not use PKCE", () => {
  const redirect = block(serverSource, "function twitchRedirectUri()", "function secureDiscordOAuthReady(");
  assert.match(redirect, /configuredPublicBaseUrl\(twitchPublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/twitch\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  const authorize = block(serverSource, "function twitchOAuthUrl(", "function discordOAuthUrl(");
  assert.match(authorize, /Authorization Code Grant/);
  assert.doesNotMatch(authorize, /code_challenge:|code_verifier:/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/twitch/start"', 'url.pathname === "/api/oauth/twitch/callback"');
  assert.match(start, /if \(!session\?\.user\) return html\(res, 401/);
  assert.match(start, /opaque: true/);
  assert.match(start, /twitchOAuthSetupPage\(\)/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const connect = block(serverSource, 'provider === "twitch"', 'provider === "canva"');
  assert.match(connect, /if \(!session\?\.user\) return json\(res, 401/);
  assert.match(connect, /opaque: true/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/twitch/callback"', 'url.pathname === "/api/oauth/canva/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /if \(error \|\| !code\)/);
  assert.match(callback, /await saveModel\(sharedModel\)/);
  assert.match(callback, /oauthCancelledBody\("Twitch"/);
  assert.match(callback, /oauthStateRejectedBody\("Twitch"/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"Twitch\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"Twitch\""));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("No Twitch code received"));
  const exchange = block(serverSource, "async function exchangeTwitchCode(", "async function exchangeDiscordCode(");
  assert.doesNotMatch(exchange, /code_verifier/);
  assert.match(exchange, /readTwitchJson/);
  assert.match(exchange, /Twitch token exchange returned no access token/);
  assert.match(exchange, /Twitch token exchange returned an unusable expiry/);
  assert.match(exchange, /Twitch token exchange returned an unusable response/);
  assert.match(exchange, /Twitch user lookup returned an unusable response/);
  assert.match(exchange, /Twitch user lookup did not return a provider account id/);
  assert.match(exchange, /twitchAccessTokenExpiresAt/);
  const refresh = block(serverSource, "async function noteTwitchRefreshFailure(", "async function validateTwitchAccessToken(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /restoreTwitchAccountSnapshot\(account, previous\)/);
  assert.match(refresh, /account\.needsReconnect = true/);
  assert.ok(refresh.indexOf("twitchAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  assert.equal(serverSource.includes('"/api/oauth/twitch/debug'), false);
  assert.equal(serverSource.includes('"/api/oauth/twitch/diagnostic'), false);
  const scopes = block(serverSource, "const twitchScopes = [", "const discordScopes = [");
  assert.match(scopes, /"moderator:read:followers"/);
  assert.doesNotMatch(scopes, /"analytics:read:games"/);
});

test("Twitch OAuth fails closed until the client id and secret are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "twitch-oauth-missing-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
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
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: "http://127.0.0.1:9",
      TWITCH_PUBLIC_APP_URL: "https://twitch-dashboard.example.test",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir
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
    for (const route of ["/api/oauth/twitch/start", "/api/oauth/connect-url?provider=twitch"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const text = await start.text();
      assert.equal(start.status, 401, `${route} ${text}`);
      assert.equal(start.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes("id.twitch.tv"), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
    }
    const postStart = await fetch(`${base}/api/oauth/start`, { method: "POST", headers: hostileHeaders });
    assert.equal(postStart.status, 404);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Twitch Setup Owner",
        email: `barton.cory.m+tw-missing-${Date.now()}@gmail.com`,
        password: "tw-oauth-password-2026",
        workspaceName: "Twitch Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/twitch/start`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 200, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /Twitch application credentials needed/);
    assert.match(setupText, /TWITCH_CLIENT_ID/);
    assert.match(setupText, /TWITCH_CLIENT_SECRET/);
    assert.match(setupText, /https:\/\/twitch-dashboard\.example\.test\/api\/oauth\/twitch\/callback/);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("127.0.0.1:9"), false);
    assert.equal(setupText.includes("id.twitch.tv"), false);
    assert.equal(setupText.includes("<img"), false);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=twitch`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409);
    assert.equal(connectBody.ok, false);
    assert.deepEqual(connectBody.missingEnv, ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]);
    assert.equal(connectBody.url, undefined);
    assert.equal(JSON.stringify(connectBody).includes("id.twitch.tv"), false);
    assert.equal(JSON.stringify(connectBody).includes("attacker.example"), false);
    assert.equal(output.text.includes("id.twitch.tv"), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Twitch callback, refresh, malformed replies, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "twitch-oauth-"));
  const mockLog = path.join(dataDir, "twitch-mock.ndjson");
  const mockMode = path.join(dataDir, "twitch-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "keep-refresh\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.TWITCH_OAUTH_MOCK_LOG || "";
const modePath = process.env.TWITCH_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const userId = "${USER_ID}";

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function tokenBody(accessToken, refreshToken, expiresIn) {
  const body = {
    access_token: accessToken,
    expires_in: expiresIn,
    scope: ["user:read:email", "clips:edit"],
    token_type: "bearer"
  };
  if (refreshToken) body.refresh_token = refreshToken;
  return body;
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "id.twitch.tv" && target.hostname !== "api.twitch.tv") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    const contentType = headers.get("content-type") || "";
    const form = contentType.includes("application/x-www-form-urlencoded") ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    await record({
      path: target.pathname,
      method,
      grantType: form.get("grant_type") || "",
      redirectUri: form.get("redirect_uri") || "",
      code: form.get("code") || "",
      codeVerifier: form.get("code_verifier") || "",
      hasRefreshToken: Boolean(form.get("refresh_token"))
    });
    if (target.hostname === "id.twitch.tv" && target.pathname === "/oauth2/authorize") {
      throw new Error("Twitch authorize host must not be called by the server");
    }
    if (target.pathname === "/oauth2/token") {
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      const grantType = form.get("grant_type") || "";
      if (grantType === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "Bad Request", status: 400, message: "Twitch refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (mode === "empty") return new Response("", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "bad-expiry") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "", "nope"));
        if (mode === "keep-refresh") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "", ${SOON_SECONDS}));
        return jsonResponse({ status: 400, message: "unexpected refresh mode" }, 400);
      }
      if (form.get("redirect_uri") !== "${CANONICAL_TWITCH_CALLBACK}") {
        return jsonResponse({ status: 400, message: "redirect mismatch" }, 400);
      }
      const code = form.get("code") || "";
      if (code === "tw-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "tw-empty") return new Response("", { status: 200 });
      if (code === "tw-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "tw-no-token") return jsonResponse({ token_type: "bearer", scope: ["user:read:email"] });
      if (code === "tw-html-error") return jsonResponse({ status: 400, message: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "tw-bad-expiry") return jsonResponse(tokenBody("synthetic-tw-access-bad-expiry", "synthetic-tw-refresh-bad", "nope"));
      if (code === "tw-zero-expiry") return jsonResponse(tokenBody("synthetic-tw-access-zero", "synthetic-tw-refresh-zero", 0));
      if (code === "tw-huge-expiry") return jsonResponse(tokenBody("synthetic-tw-access-huge", "synthetic-tw-refresh-huge", ${HUGE_SECONDS}));
      if (code === "tw-no-user") return jsonResponse(tokenBody("synthetic-tw-access-no-user", "synthetic-tw-refresh-no-user", ${FOUR_HOURS}));
      if (code === "tw-bad-user") return jsonResponse(tokenBody("synthetic-tw-access-bad-user", "synthetic-tw-refresh-bad-user", ${FOUR_HOURS}));
      if (code === "tw-soon") return jsonResponse(tokenBody("${SOON_TOKEN}", "${SOON_REFRESH}", ${SOON_SECONDS}));
      if (code === "tw-ok") return jsonResponse(tokenBody("${ACCESS_TOKEN}", "${REFRESH_TOKEN}", ${FOUR_HOURS}));
      return jsonResponse({ status: 400, message: "unknown synthetic code" }, 400);
    }
    if (target.pathname === "/oauth2/validate") {
      const authorization = headers.get("authorization") || "";
      if (!authorization.startsWith("OAuth ")) return jsonResponse({ status: 401, message: "invalid access token" }, 401);
      return jsonResponse({ client_id: "${CLIENT_ID}", login: "social_cues", scopes: ["user:read:email"], user_id: userId, expires_in: ${FOUR_HOURS} });
    }
    if (target.pathname === "/helix/users") {
      const authorization = headers.get("authorization") || "";
      if (authorization.includes("synthetic-tw-access-bad-user")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (authorization.includes("synthetic-tw-access-no-user")) return jsonResponse({ data: [] });
      if (!authorization.startsWith("Bearer ")) return jsonResponse({ error: "Unauthorized", status: 401, message: "missing token" }, 401);
      return jsonResponse({ data: [{ id: userId, login: "social_cues", display_name: "Social Cues" }] });
    }
    return jsonResponse({ error: "Not Found", status: 404, message: "unexpected Twitch path" }, 404);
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
      TWITCH_PUBLIC_APP_URL: "https://twitch-dashboard.example.test",
      TWITCH_CLIENT_ID: CLIENT_ID,
      TWITCH_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      TWITCH_OAUTH_MOCK_LOG: mockLog,
      TWITCH_OAUTH_MOCK_MODE: mockMode
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const hostileHeaders = {
    host: "attacker.example",
    "x-forwarded-host": "attacker.example",
    "x-forwarded-proto": "http"
  };

  async function readCalls() {
    try {
      const text = await readFile(mockLog, "utf8");
      return text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }

  async function readDocument() {
    return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
  }

  async function storedTwitchAccount() {
    const accounts = twitchAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Twitch account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const loggedOutStart = await fetch(`${base}/api/oauth/twitch/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    const loggedOutConnect = await fetch(`${base}/api/oauth/connect-url?provider=twitch`, { headers: hostileHeaders });
    assert.equal(loggedOutConnect.status, 401);
    assert.equal((await readCalls()).length, 0);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/twitch/callback?code=tw-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /Twitch wasn(?:'|&#39;)t connected/);
    assert.match(badText, /already used/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Twitch Owner",
        email: `barton.cory.m+tw-oauth-${Date.now()}@gmail.com`,
        password: "tw-oauth-password-2026",
        workspaceName: "Twitch OAuth Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const token = signupBody.session?.token || "";
    const ownerId = signupBody.user?.id || "";
    assert.ok(token);
    assert.ok(ownerId);
    const authHeaders = { ...hostileHeaders, Authorization: `Bearer ${token}` };

    const otherSignup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Twitch Other",
        email: `barton.cory.m+tw-oauth-other-${Date.now()}@gmail.com`,
        password: "tw-oauth-password-2026",
        workspaceName: "Twitch Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startTwitch(route = "/api/oauth/twitch/start") {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      const isConnect = route.includes("connect-url");
      const bodyText = await start.text();
      assert.equal(start.status, isConnect ? 200 : 302, bodyText);
      const location = new URL(isConnect ? JSON.parse(bodyText).url : start.headers.get("location"));
      assert.equal(location.origin, "https://id.twitch.tv");
      assert.equal(location.pathname, "/oauth2/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_TWITCH_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
      assert.equal(location.searchParams.get("response_type"), "code");
      assert.equal(location.searchParams.has("code_challenge"), false);
      assert.equal(location.searchParams.has("code_verifier"), false);
      assert.equal(location.href.includes(CLIENT_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.equal(state.includes(ownerId), false);
      assert.equal(state.includes(CLIENT_SECRET), false);
      const document = await readDocument();
      const record = walkRecords(document, value => value.provider === "twitch" && value.state === state)[0];
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.redirectUri, CANONICAL_TWITCH_CALLBACK);
      assert.equal(record?.codeVerifier, undefined);
      return state;
    }

    async function finishTwitch(code, state, headers = authHeaders) {
      return fetch(`${base}/api/oauth/twitch/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { headers });
    }

    const connectState = await startTwitch("/api/oauth/connect-url?provider=twitch");
    const directState = await startTwitch();
    assert.notEqual(connectState, directState);

    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishTwitch("tw-ok", directState);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /Twitch connected and token stored/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(CLIENT_SECRET), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /oauth2/token",
      "GET /helix/users"
    ]);
    assert.equal(okCalls[0].redirectUri, CANONICAL_TWITCH_CALLBACK);
    assert.equal(okCalls[0].code, "tw-ok");
    assert.equal(okCalls[0].codeVerifier, "");
    const stored = await storedTwitchAccount();
    assert.equal(stored.providerAccountId, USER_ID);
    assert.equal(stored.handle, "@social_cues");
    assert.equal(stored.status, "connected");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(secondsUntil(stored.tokenExpiresAt) > FOUR_HOURS - 120 && secondsUntil(stored.tokenExpiresAt) < FOUR_HOURS + 30, stored.tokenExpiresAt);
    const status = await fetch(`${base}/api/oauth/twitch/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.redirectUri, CANONICAL_TWITCH_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes(CLIENT_SECRET), false);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishTwitch("tw-ok", directState);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const loggedOutState = await startTwitch();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOutCallback = await finishTwitch("tw-ok", loggedOutState, hostileHeaders);
    const loggedOutText = await loggedOutCallback.text();
    assert.equal(loggedOutCallback.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishTwitch("tw-ok", loggedOutState);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /Twitch connected and token stored/);

    const wrongOwnerState = await startTwitch();
    const wrongOwner = await finishTwitch("tw-ok", wrongOwnerState, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);

    for (const [code, pattern] of [
      ["tw-null", /wasn(?:'|&#39;)t connected/],
      ["tw-empty", /wasn(?:'|&#39;)t connected/],
      ["tw-html", /wasn(?:'|&#39;)t connected/],
      ["tw-no-token", /wasn(?:'|&#39;)t connected/],
      ["tw-html-error", /wasn(?:'|&#39;)t connected/],
      ["tw-bad-expiry", /wasn(?:'|&#39;)t connected/],
      ["tw-zero-expiry", /wasn(?:'|&#39;)t connected/],
      ["tw-huge-expiry", /wasn(?:'|&#39;)t connected/],
      ["tw-no-user", /wasn(?:'|&#39;)t connected/],
      ["tw-bad-user", /wasn(?:'|&#39;)t connected/]
    ]) {
      const attempt = await startTwitch();
      const response = await finishTwitch(code, attempt);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}`);
      assert.match(text, pattern, `${code}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</div>"))}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-tw-access-bad-expiry",
      "synthetic-tw-access-zero",
      "synthetic-tw-access-huge",
      "synthetic-tw-access-no-user",
      "synthetic-tw-access-bad-user",
      CLIENT_SECRET
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    const cancelledState = await startTwitch();
    const cancelledResponse = await fetch(`${base}/api/oauth/twitch/callback?error=access_denied&error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelledState)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /Twitch wasn(?:'|&#39;)t connected/);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes("onerror"), false);
    assert.equal(cancelledText.includes("<img"), false);
    const cancelledMatches = walkRecords(await readDocument(), value => value.provider === "twitch" && value.state === cancelledState);
    assert.equal(cancelledMatches.some(item => item.ownerUserId), false);
    assert.equal(cancelledMatches.some(item => item.expiresAt && !item.ownerUserId), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishTwitch("tw-ok", cancelledState);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const providerErrorState = await startTwitch();
    const providerError = await fetch(`${base}/api/oauth/twitch/callback?error=access_denied&error_description=${encodeURIComponent("provider said <b>no</b>")}&state=${encodeURIComponent(providerErrorState)}`, {
      headers: authHeaders
    });
    const providerErrorText = await providerError.text();
    assert.match(providerErrorText, /Twitch wasn(?:'|&#39;)t connected/);
    assert.equal(providerErrorText.includes("provider said"), false);
    assert.equal(providerErrorText.includes("<b>"), false);
    const providerErrorReplay = await finishTwitch("tw-ok", providerErrorState);
    assert.equal(providerErrorReplay.status, 400);
    assert.match(await providerErrorReplay.text(), /already used/);

    const missingCodeState = await startTwitch();
    const missingCodeResponse = await fetch(`${base}/api/oauth/twitch/callback?state=${encodeURIComponent(missingCodeState)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No Twitch code received/);
    const missingCodeReplay = await finishTwitch("tw-ok", missingCodeState);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);

    const soonState = await startTwitch();
    const soonCallback = await finishTwitch("tw-soon", soonState);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Twitch connected and token stored/);
    const soonAccount = await storedTwitchAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(secondsUntil(soonAccount.tokenExpiresAt) > 60 && secondsUntil(soonAccount.tokenExpiresAt) < 180, soonAccount.tokenExpiresAt);

    const refreshed = await fetch(`${base}/api/oauth/twitch/status`, { headers: authHeaders });
    assert.equal(refreshed.status, 200, await refreshed.text());
    const refreshCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].codeVerifier, "");
    assert.equal(refreshCalls[0].hasRefreshToken, true);
    const refreshedAccount = await storedTwitchAccount();
    assert.equal(decryptCredential(refreshedAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(refreshedAccount.refreshCredential), SOON_REFRESH);
    assert.equal(refreshedAccount.status, "connected");
    assert.equal(refreshedAccount.needsReconnect, undefined);

    await writeFile(mockMode, "fail\n");
    const stableAccess = decryptCredential(refreshedAccount.credential);
    const stableRefresh = decryptCredential(refreshedAccount.refreshCredential);
    const failed = await fetch(`${base}/api/oauth/twitch/status`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.equal(failedBody.connectionState, "needs-reconnect");
    assert.equal(child.exitCode, null, output.text);
    const failedAccount = await storedTwitchAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), stableRefresh);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || failedAccount.refreshError || "", /Twitch refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");

    await writeFile(mockMode, "malformed\n");
    const malformed = await fetch(`${base}/api/oauth/twitch/status`, { headers: authHeaders });
    assert.equal(malformed.status, 200, await malformed.text());
    assert.equal(child.exitCode, null, output.text);
    const malformedAccount = await storedTwitchAccount();
    assert.equal(decryptCredential(malformedAccount.credential), stableAccess);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), stableRefresh);

    await writeFile(mockMode, "html\n");
    const htmlRefresh = await fetch(`${base}/api/oauth/twitch/status`, { headers: authHeaders });
    assert.equal(htmlRefresh.status, 200, await htmlRefresh.text());
    assert.equal(child.exitCode, null, output.text);
    const htmlAccount = await storedTwitchAccount();
    assert.equal(decryptCredential(htmlAccount.credential), stableAccess);
    assert.equal(decryptCredential(htmlAccount.refreshCredential), stableRefresh);
    assert.equal(htmlAccount.needsReconnect, true);
    assert.equal(JSON.stringify(await readDocument()).includes(CLIENT_SECRET), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
