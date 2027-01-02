// Etsy OAuth checks. Runs the real Social Cues server with a fake Etsy API.
// Does not call Etsy or any other outside service.
// Run from the repository root: node --test etsy-oauth.contract.test.mjs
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
const CANONICAL_CALLBACK = "https://etsy-dashboard.example.test/api/oauth/etsy/callback";
const HOSTILE_APP_URL = "https://etsy-dashboard.example.test/\"><img src=x onerror=alert(1)>";
const HOSTILE_CALLBACK = `${HOSTILE_APP_URL}/api/oauth/etsy/callback`;
const ENCRYPTION_KEY = "etsy-oauth-test-encryption-key";
const SESSION_SECRET = "etsy-oauth-test-session-secret";
const KEYSTRING = "etsy-test-keystring";
const SHARED_SECRET = "etsy-test-shared-secret";
const API_KEY = `${KEYSTRING}:${SHARED_SECRET}`;
const USER_ID = "12345678";
const SHOP_ID = 424242;
const ACCESS_TOKEN = `${USER_ID}.synthetic-etsy-access-ok`;
const REFRESH_TOKEN = "synthetic-etsy-refresh-ok";
const NO_REFRESH_ACCESS = `${USER_ID}.synthetic-etsy-access-no-refresh`;
const SOON_TOKEN = `${USER_ID}.synthetic-etsy-access-soon`;
const SOON_REFRESH = "synthetic-etsy-refresh-soon";
const REFRESHED_TOKEN = `${USER_ID}.synthetic-etsy-access-refreshed`;
const ROTATED_TOKEN = `${USER_ID}.synthetic-etsy-access-rotated`;
const ROTATED_REFRESH = "synthetic-etsy-refresh-rotated";
const SAVE_FAIL_TOKEN = `${USER_ID}.synthetic-etsy-access-save-fail`;
const SCOPES = "shops_r listings_r transactions_r";
const HOUR = 3600;
const SOON_SECONDS = 120;
const HUGE_SECONDS = 24 * 60 * 60 + 1;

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

function etsyAccounts(document) {
  return walkRecords(document, value => value.platform === "etsy" && value.oauthProvider === "etsy" && value.providerAccountId);
}

function stateEmbedsVerifier(state, verifier) {
  const value = String(state || "");
  if (!verifier || !value) return false;
  if (value.includes(verifier) || value.includes(encodeURIComponent(verifier))) return true;
  const payloads = [value, value.replace(/^state-/, "")];
  for (const payload of payloads) {
    try {
      const decoded = Buffer.from(payload, "base64url").toString("utf8");
      if (decoded.includes(verifier) || decoded.includes("code_verifier") || decoded.includes("codeVerifier")) return true;
    } catch {
      // Opaque state is not a JSON payload.
    }
  }
  return false;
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "ETSY_OAUTH_MOCK_LOG", "ETSY_OAUTH_MOCK_MODE", "ETSY_OAUTH_TEST_SAVE_FAILURE"].includes(name)) {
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

test("Etsy redirect URI is canonical and PKCE stays on the server", () => {
  const redirect = block(serverSource, "function etsyRedirectUri()", "function linkedInRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(etsyPublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/etsy\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  const authorize = block(serverSource, "function etsyOAuthUrl(", "function linkedInMissingCredentialEnv(");
  assert.match(authorize, /code_challenge: challenge/);
  assert.match(authorize, /code_challenge_method: "S256"/);
  assert.doesNotMatch(authorize, /code_verifier/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/etsy/start"', 'url.pathname === "/api/oauth/etsy/callback"');
  assert.match(start, /if \(!session\?\.user\) return html\(res, 401/);
  assert.match(start, /if \(!etsyClientId\) return html\(res, 200, etsyOAuthSetupPage\(\)\)/);
  assert.match(start, /opaque: true/);
  assert.match(start, /codeVerifier: verifier/);
  assert.match(start, /codeChallenge\(verifier\)/);
  assert.doesNotMatch(start, /code_verifier: verifier/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const connect = block(serverSource, 'provider === "etsy"', 'provider === "shopify"');
  assert.match(connect, /if \(!session\?\.user\) return json\(res, 401/);
  assert.match(connect, /if \(!etsyClientId\)/);
  assert.match(connect, /opaque: true/);
  assert.match(connect, /codeVerifier: verifier/);
  assert.doesNotMatch(connect, /code_verifier: verifier/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/etsy/callback"', 'url.pathname === "/api/oauth/linkedin/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /oauthCancelledBody\("Etsy"/);
  assert.match(callback, /oauthStateRejectedBody\("Etsy"/);
  assert.match(callback, /oauthStateRejectedBody\("Etsy", "etsy"\)/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"Etsy\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"Etsy\""));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("No Etsy code received"));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("oauthStateRejectedBody(\"Etsy\""));
  const exchange = block(serverSource, "async function exchangeEtsyCode(", "function patreonJsonObject(");
  assert.match(exchange, /code_verifier: verifier/);
  assert.match(exchange, /readEtsyJson/);
  assert.match(exchange, /Etsy token exchange returned no access token/);
  assert.match(exchange, /Etsy token exchange returned an unusable expiry/);
  assert.match(exchange, /Etsy token exchange returned an unusable response/);
  assert.match(exchange, /Etsy did not return a provider account id/);
  assert.match(exchange, /etsyAccessTokenExpiresAt/);
  assert.doesNotMatch(exchange, /client_secret/);
  const refresh = block(serverSource, "async function noteEtsyRefreshFailure(", "async function refreshPatreonAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.match(refresh, /grant_type: "refresh_token"/);
  assert.match(refresh, /client_id: etsyClientId/);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /restoreEtsyAccountSnapshot\(account, previous\)/);
  assert.match(refresh, /account\.needsReconnect = true/);
  assert.match(refresh, /account\.refreshError = message/);
  assert.doesNotMatch(refresh, /client_secret/);
  assert.doesNotMatch(refresh, /code_verifier/);
  assert.ok(refresh.indexOf("etsyAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  const api = block(serverSource, "async function etsyApi(", "async function linkedInApi(");
  assert.match(api, /"x-api-key": etsyApiKeyHeader\(\)/);
  assert.match(api, /readEtsyJson/);
  const worker = block(serverSource, "async function processTokenRefreshWorkerJob(", "async function processScheduledPublishWorkerJob(");
  assert.match(worker, /etsy: refreshEtsyAccount/);
  assert.match(worker, /platform === "etsy"/);
  assert.match(worker, /account\.refreshError = error\.message/);
  assert.match(serverSource, /supportedRefreshPlatforms = new Set\(\[[^\]]*"etsy"/);
  assert.equal(serverSource.includes('"/api/oauth/etsy/debug'), false);
  assert.equal(serverSource.includes('"/api/oauth/etsy/diagnostic'), false);
  assert.equal(serverSource.includes('"/api/etsy/debug'), false);
  const scopes = block(serverSource, "const etsyScopes = [", "const linkedInIdentityScopes = [");
  assert.match(scopes, /"shops_r"/);
  assert.match(scopes, /"listings_r"/);
  assert.match(scopes, /"transactions_r"/);
  assert.doesNotMatch(scopes, /"listings_w"/);
  assert.doesNotMatch(scopes, /"email_r"/);
});

test("Etsy OAuth fails closed until the keystring is configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "etsy-oauth-missing-"));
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
      ETSY_PUBLIC_APP_URL: HOSTILE_APP_URL,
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
    for (const route of ["/api/oauth/etsy/start", "/api/oauth/connect-url?provider=etsy"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const text = await start.text();
      assert.equal(start.status, 401, `${route} ${text}`);
      assert.equal(start.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes("<img"), false);
      assert.equal(text.includes("api.etsy.com"), false);
      assert.equal(text.includes("www.etsy.com"), false);
      assert.equal(text.includes(SHARED_SECRET), false);
    }
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Etsy Setup Owner",
        email: `barton.cory.m+etsy-missing-${Date.now()}@gmail.com`,
        password: "etsy-oauth-password-2026",
        workspaceName: "Etsy Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/etsy/start`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 200, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /Etsy app setup needed/);
    assert.match(setupText, /ETSY_CLIENT_ID/);
    assert.match(setupText, /ETSY_CLIENT_SECRET/);
    assert.match(setupText, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(setupText.includes("<img"), false);
    assert.match(setupText, /\/api\/oauth\/etsy\/callback/);
    assert.equal(setupText.includes("<img"), false);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("127.0.0.1:9"), false);
    assert.equal(setupText.includes("api.etsy.com"), false);
    assert.equal(setupText.includes("www.etsy.com"), false);
    assert.equal(setupText.includes(HOSTILE_CALLBACK), false, setupText);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=etsy`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409);
    assert.equal(connectBody.ok, false);
    assert.deepEqual(connectBody.missingEnv, ["ETSY_CLIENT_ID"]);
    assert.equal(connectBody.url, undefined);
    assert.equal(connectBody.redirectUri, HOSTILE_CALLBACK);
    assert.equal(JSON.stringify(connectBody).includes("api.etsy.com"), false);
    assert.equal(JSON.stringify(connectBody).includes("www.etsy.com"), false);
    assert.equal(JSON.stringify(connectBody).includes("attacker.example"), false);
    assert.equal(output.text.includes("api.etsy.com"), false);
    assert.equal(output.text.includes("www.etsy.com"), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Etsy callback, server-side PKCE, refresh, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "etsy-oauth-"));
  const mockLog = path.join(dataDir, "etsy-mock.ndjson");
  const mockMode = path.join(dataDir, "etsy-mock-mode.txt");
  const saveFailure = path.join(dataDir, "etsy-save-failure.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "keep-refresh\n");
  await writeFile(saveFailure, "0\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.ETSY_OAUTH_MOCK_LOG || "";
const modePath = process.env.ETSY_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const userId = "${USER_ID}";
const apiKey = ${JSON.stringify(API_KEY)};
const secret = ${JSON.stringify(SHARED_SECRET)};

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function tokenBody(accessToken, refreshToken, expiresIn) {
  const body = {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
    scope: "${SCOPES}"
  };
  if (refreshToken) body.refresh_token = refreshToken;
  return body;
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "api.etsy.com") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    const contentType = headers.get("content-type") || "";
    const form = contentType.includes("application/x-www-form-urlencoded") ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    const bodyText = String(init.body || "");
    await record({
      path: target.pathname,
      method,
      grantType: form.get("grant_type") || "",
      redirectUri: form.get("redirect_uri") || "",
      clientId: form.get("client_id") || "",
      code: form.get("code") || "",
      codeVerifier: form.get("code_verifier") || "",
      refreshToken: form.get("refresh_token") || "",
      apiKey: headers.get("x-api-key") || "",
      secretInBody: bodyText.includes(secret),
      secretInUrl: target.href.includes(secret)
    });
    if (target.hostname === "www.etsy.com") throw new Error("Etsy authorize host must not be called by the server");
    if (target.pathname === "/v3/public/oauth/token") {
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      const grantType = form.get("grant_type") || "";
      if (form.get("client_id") !== ${JSON.stringify(KEYSTRING)}) {
        return jsonResponse({ error: "invalid_client", error_description: "unexpected client id" }, 401);
      }
      if (grantType === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "invalid_grant", error_description: "Etsy refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (mode === "empty") return new Response("", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "bad-expiry") return jsonResponse(tokenBody("${ROTATED_TOKEN}", "", "nope"));
        if (mode === "save-fail") return jsonResponse(tokenBody("${SAVE_FAIL_TOKEN}", "${ROTATED_REFRESH}", ${SOON_SECONDS}));
        if (mode === "rotate") return jsonResponse(tokenBody("${ROTATED_TOKEN}", "${ROTATED_REFRESH}", ${SOON_SECONDS}));
        if (mode === "keep-refresh") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "", ${SOON_SECONDS}));
        return jsonResponse({ error: "invalid_request", error_description: "unexpected refresh mode" }, 400);
      }
      if (form.get("redirect_uri") !== "${CANONICAL_CALLBACK}") {
        return jsonResponse({ error: "invalid_grant", error_description: "redirect mismatch" }, 400);
      }
      const code = form.get("code") || "";
      if (!form.get("code_verifier")) return jsonResponse({ error: "invalid_request", error_description: "missing verifier" }, 400);
      if (code === "etsy-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "etsy-empty") return new Response("", { status: 200 });
      if (code === "etsy-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "etsy-array") return jsonResponse([]);
      if (code === "etsy-no-token") return jsonResponse({ token_type: "Bearer", expires_in: ${HOUR}, scope: "${SCOPES}" });
      if (code === "etsy-html-error") return jsonResponse({ error: "invalid_request", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "etsy-bad-expiry") return jsonResponse(tokenBody("${USER_ID}.synthetic-etsy-access-bad-expiry", "synthetic-etsy-refresh-bad", "nope"));
      if (code === "etsy-zero-expiry") return jsonResponse(tokenBody("${USER_ID}.synthetic-etsy-access-zero", "synthetic-etsy-refresh-zero", 0));
      if (code === "etsy-huge-expiry") return jsonResponse(tokenBody("${USER_ID}.synthetic-etsy-access-huge", "synthetic-etsy-refresh-huge", ${HUGE_SECONDS}));
      if (code === "etsy-no-user") return jsonResponse(tokenBody("synthetic-etsy-access-no-user", "synthetic-etsy-refresh-no-user", ${HOUR}));
      if (code === "etsy-html-user") return jsonResponse(tokenBody("${USER_ID}.synthetic-etsy-access-html-user", "synthetic-etsy-refresh-html-user", ${HOUR}));
      if (code === "etsy-html-shops") return jsonResponse(tokenBody("${USER_ID}.synthetic-etsy-access-html-shops", "synthetic-etsy-refresh-html-shops", ${HOUR}));
      if (code === "etsy-no-refresh") return jsonResponse(tokenBody("${NO_REFRESH_ACCESS}", "", ${SOON_SECONDS}));
      if (code === "etsy-soon") return jsonResponse(tokenBody("${SOON_TOKEN}", "${SOON_REFRESH}", ${SOON_SECONDS}));
      if (code === "etsy-ok") return jsonResponse(tokenBody("${ACCESS_TOKEN}", "${REFRESH_TOKEN}", ${HOUR}));
      return jsonResponse({ error: "invalid_request", error_description: "unknown synthetic code" }, 400);
    }
    const authorization = headers.get("authorization") || "";
    if (target.pathname === \`/v3/application/users/\${userId}\`) {
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      if (mode === "html-user" || authorization.includes("synthetic-etsy-access-html-user")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (authorization.includes("synthetic-etsy-access-no-user")) return jsonResponse({});
      if (headers.get("x-api-key") !== apiKey) return jsonResponse({ error: "invalid_api_key" }, 401);
      return jsonResponse({ user_id: Number(userId), login_name: "socialcues" });
    }
    if (target.pathname === \`/v3/application/users/\${userId}/shops\`) {
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      if (mode === "html-shops" || authorization.includes("synthetic-etsy-access-html-shops") || authorization.includes("synthetic-etsy-access-html-user")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (headers.get("x-api-key") !== apiKey) return jsonResponse({ error: "invalid_api_key" }, 401);
      return jsonResponse({ count: 1, results: [{ shop_id: ${SHOP_ID}, shop_name: "Social Cues Studio", user_id: Number(userId) }] });
    }
    if (target.pathname === "/v3/application/shops/${SHOP_ID}/listings" || target.pathname === "/v3/application/shops/${SHOP_ID}/receipts") {
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      if (mode === "html-shops") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      return jsonResponse({ count: 0, results: [] });
    }
    return jsonResponse({ error: "unexpected Etsy path" }, 404);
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
      ETSY_PUBLIC_APP_URL: "https://etsy-dashboard.example.test",
      ETSY_CLIENT_ID: KEYSTRING,
      ETSY_CLIENT_SECRET: SHARED_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      ETSY_OAUTH_MOCK_LOG: mockLog,
      ETSY_OAUTH_MOCK_MODE: mockMode,
      ETSY_OAUTH_TEST_SAVE_FAILURE: saveFailure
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

  async function storedEtsyAccount() {
    const accounts = etsyAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Etsy account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const loggedOutStart = await fetch(`${base}/api/oauth/etsy/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    assert.equal(loggedOutStart.headers.get("location"), null);
    const loggedOutConnect = await fetch(`${base}/api/oauth/connect-url?provider=etsy`, { headers: hostileHeaders });
    assert.equal(loggedOutConnect.status, 401);
    assert.equal((await readCalls()).length, 0);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/etsy/callback?code=etsy-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /Etsy wasn(?:'|&#39;)t connected/);
    assert.match(badText, /already used/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Etsy Owner",
        email: `barton.cory.m+etsy-oauth-${Date.now()}@gmail.com`,
        password: "etsy-oauth-password-2026",
        workspaceName: "Etsy OAuth Workspace"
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
        name: "Etsy Other",
        email: `barton.cory.m+etsy-oauth-other-${Date.now()}@gmail.com`,
        password: "etsy-oauth-password-2026",
        workspaceName: "Etsy Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startEtsy(route = "/api/oauth/etsy/start") {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      const isConnect = route.includes("connect-url");
      const bodyText = await start.text();
      assert.equal(start.status, isConnect ? 200 : 302, bodyText);
      const parsed = isConnect ? JSON.parse(bodyText) : null;
      const location = new URL(isConnect ? parsed.url : start.headers.get("location"));
      assert.equal(location.origin, "https://www.etsy.com");
      assert.equal(location.pathname, "/oauth/connect");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), KEYSTRING);
      assert.equal(location.searchParams.get("response_type"), "code");
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      assert.match(location.searchParams.get("scope") || "", /shops_r/);
      assert.match(location.searchParams.get("scope") || "", /transactions_r/);
      assert.doesNotMatch(location.searchParams.get("scope") || "", /listings_w/);
      assert.doesNotMatch(location.searchParams.get("scope") || "", /email_r/);
      assert.equal(location.searchParams.has("code_verifier"), false);
      assert.equal(location.href.includes(SHARED_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.equal(state.includes(ownerId), false);
      assert.equal(state.includes(SHARED_SECRET), false);
      const document = await readDocument();
      const record = walkRecords(document, value => value.provider === "etsy" && value.state === state && value.codeVerifier)[0];
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.redirectUri, CANONICAL_CALLBACK);
      assert.ok(record?.codeVerifier);
      assert.equal(stateEmbedsVerifier(state, record.codeVerifier), false);
      assert.equal(location.href.includes(record.codeVerifier), false);
      assert.equal(location.searchParams.get("code_challenge"), crypto.createHash("sha256").update(record.codeVerifier).digest("base64url"));
      const events = walkRecords(document, value => value.type === "oauth-event" || value.event === "state_issued");
      assert.equal(JSON.stringify(events).includes(record.codeVerifier), false);
      if (isConnect) {
        assert.equal(JSON.stringify(parsed).includes(record.codeVerifier), false);
        assert.equal(parsed.state, undefined);
      }
      assert.equal(output.text.includes(record.codeVerifier), false);
      return { state, verifier: record.codeVerifier };
    }

    async function finishEtsy(code, state, headers = authHeaders) {
      return fetch(`${base}/api/oauth/etsy/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { headers, redirect: "manual" });
    }

    const connectStart = await startEtsy("/api/oauth/connect-url?provider=etsy");
    const directStart = await startEtsy();
    assert.notEqual(connectStart.state, directStart.state);

    const missingRefreshStart = await startEtsy();
    const callsBeforeMissing = (await readCalls()).length;
    const missingRefresh = await finishEtsy("etsy-no-refresh", missingRefreshStart.state);
    const missingText = await missingRefresh.text();
    assert.equal(missingRefresh.status, 200, missingText);
    assert.match(missingText, /Etsy connected and token stored/);
    assert.equal(missingText.includes(NO_REFRESH_ACCESS), false);
    assert.equal(missingText.includes(missingRefreshStart.verifier), false);
    const missingAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(missingAccount.credential), NO_REFRESH_ACCESS);
    assert.equal(missingAccount.refreshCredential, undefined);
    const missingStatus = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    const missingStatusBody = await missingStatus.json();
    assert.equal(missingStatus.status, 200, JSON.stringify(missingStatusBody));
    assert.equal(missingStatusBody.connectionState?.needsReconnect, true);
    assert.match(missingStatusBody.refreshError || "", /refresh token is missing/);
    const missingAfter = await storedEtsyAccount();
    assert.equal(decryptCredential(missingAfter.credential), NO_REFRESH_ACCESS);
    assert.equal(missingAfter.refreshCredential, undefined);
    assert.equal(missingAfter.needsReconnect, true);
    assert.match(missingAfter.refreshError || missingAfter.lastTokenError || "", /refresh token is missing/);
    assert.equal((await readCalls()).slice(callsBeforeMissing).some(call => call.grantType === "refresh_token"), false);

    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishEtsy("etsy-ok", directStart.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /Etsy connected and token stored/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(SHARED_SECRET), false);
    assert.equal(okText.includes(directStart.verifier), false);
    assert.equal(String(okCallback.headers.get("set-cookie") || "").includes(directStart.verifier), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /v3/public/oauth/token",
      `GET /v3/application/users/${USER_ID}`,
      `GET /v3/application/users/${USER_ID}/shops`
    ]);
    assert.equal(okCalls[0].redirectUri, CANONICAL_CALLBACK);
    assert.equal(okCalls[0].clientId, KEYSTRING);
    assert.equal(okCalls[0].code, "etsy-ok");
    assert.equal(okCalls[0].codeVerifier, directStart.verifier);
    assert.equal(okCalls[0].secretInBody, false);
    assert.equal(okCalls[0].secretInUrl, false);
    assert.equal(okCalls[0].apiKey, "");
    assert.equal(okCalls[1].apiKey, API_KEY);
    assert.equal(okCalls[2].apiKey, API_KEY);
    const stored = await storedEtsyAccount();
    assert.equal(stored.providerAccountId, USER_ID);
    assert.equal(stored.handle, "Social Cues Studio");
    assert.equal(stored.status, "connected");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(secondsUntil(stored.tokenExpiresAt) > HOUR - 120 && secondsUntil(stored.tokenExpiresAt) < HOUR + 30, stored.tokenExpiresAt);
    assert.equal(JSON.stringify(await readDocument()).includes(directStart.verifier), false);
    const status = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200, JSON.stringify(statusBody));
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.redirectUri, CANONICAL_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes(SHARED_SECRET), false);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(statusBody).includes(directStart.verifier), false);
    const shops = await fetch(`${base}/api/etsy/shops`, { headers: authHeaders });
    const shopsBody = await shops.json();
    assert.equal(shops.status, 200, JSON.stringify(shopsBody));
    assert.equal(shopsBody.shops?.[0]?.shop_name, "Social Cues Studio");

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishEtsy("etsy-ok", directStart.state);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const loggedOutStartState = await startEtsy();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOutCallback = await finishEtsy("etsy-ok", loggedOutStartState.state, hostileHeaders);
    const loggedOutText = await loggedOutCallback.text();
    assert.equal(loggedOutCallback.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishEtsy("etsy-ok", loggedOutStartState.state);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /Etsy connected and token stored/);

    const wrongOwnerStart = await startEtsy();
    const wrongOwner = await finishEtsy("etsy-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);
    assert.equal(wrongOwnerText.includes(wrongOwnerStart.verifier), false);

    for (const [code, pattern] of [
      ["etsy-null", /wasn(?:'|&#39;)t connected/],
      ["etsy-empty", /wasn(?:'|&#39;)t connected/],
      ["etsy-html", /wasn(?:'|&#39;)t connected/],
      ["etsy-array", /wasn(?:'|&#39;)t connected/],
      ["etsy-no-token", /wasn(?:'|&#39;)t connected/],
      ["etsy-html-error", /wasn(?:'|&#39;)t connected/],
      ["etsy-bad-expiry", /wasn(?:'|&#39;)t connected/],
      ["etsy-zero-expiry", /wasn(?:'|&#39;)t connected/],
      ["etsy-huge-expiry", /wasn(?:'|&#39;)t connected/],
      ["etsy-no-user", /wasn(?:'|&#39;)t connected/],
      ["etsy-html-user", /Etsy connected and token stored/],
      ["etsy-html-shops", /Etsy connected and token stored/]
    ]) {
      const attempt = await startEtsy();
      const response = await finishEtsy(code, attempt.state);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}`);
      assert.match(text, pattern, `${code}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</div>"))}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(text.includes(attempt.verifier), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      `${USER_ID}.synthetic-etsy-access-bad-expiry`,
      `${USER_ID}.synthetic-etsy-access-zero`,
      `${USER_ID}.synthetic-etsy-access-huge`,
      "synthetic-etsy-access-no-user",
      SHARED_SECRET
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    await writeFile(mockMode, "html-shops\n");
    const htmlShops = await fetch(`${base}/api/etsy/shops`, { headers: authHeaders });
    const htmlShopsText = await htmlShops.text();
    assert.equal(htmlShops.status, 500, htmlShopsText);
    assert.equal(htmlShopsText.includes("<img"), false, htmlShopsText);
    assert.equal(htmlShopsText.includes(SHARED_SECRET), false);
    assert.equal(child.exitCode, null, output.text);
    const htmlListings = await fetch(`${base}/api/etsy/listings`, { headers: authHeaders });
    assert.equal(htmlListings.status, 500, await htmlListings.text());
    assert.equal(child.exitCode, null, output.text);
    await writeFile(mockMode, "keep-refresh\n");

    const cancelledStart = await startEtsy();
    const cancelledResponse = await fetch(`${base}/api/oauth/etsy/callback?error=access_denied&error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelledStart.state)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /Etsy wasn(?:'|&#39;)t connected/);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes("onerror"), false);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes(cancelledStart.verifier), false);
    const cancelledMatches = walkRecords(await readDocument(), value => value.provider === "etsy" && value.state === cancelledStart.state);
    assert.equal(cancelledMatches.some(item => item.ownerUserId), false);
    assert.equal(cancelledMatches.some(item => item.codeVerifier), false);
    assert.equal(cancelledMatches.some(item => item.expiresAt && !item.ownerUserId), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishEtsy("etsy-ok", cancelledStart.state);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const providerErrorStart = await startEtsy();
    const providerError = await fetch(`${base}/api/oauth/etsy/callback?error=access_denied&error_description=${encodeURIComponent("provider said <b>no</b>")}&state=${encodeURIComponent(providerErrorStart.state)}`, {
      headers: authHeaders
    });
    const providerErrorText = await providerError.text();
    assert.match(providerErrorText, /Etsy wasn(?:'|&#39;)t connected/);
    assert.equal(providerErrorText.includes("provider said"), false);
    assert.equal(providerErrorText.includes("<b>"), false);
    const providerErrorReplay = await finishEtsy("etsy-ok", providerErrorStart.state);
    assert.equal(providerErrorReplay.status, 400);
    assert.match(await providerErrorReplay.text(), /already used/);

    const missingCodeStart = await startEtsy();
    const missingCodeResponse = await fetch(`${base}/api/oauth/etsy/callback?state=${encodeURIComponent(missingCodeStart.state)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No Etsy code received/);
    const missingCodeReplay = await finishEtsy("etsy-ok", missingCodeStart.state);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);

    const verifierStart = await startEtsy();
    const verifierDocument = await readDocument();
    const strip = value => {
      if (!value || typeof value !== "object") return;
      if (value.state === verifierStart.state && Object.prototype.hasOwnProperty.call(value, "codeVerifier")) delete value.codeVerifier;
      for (const child of Object.values(value)) strip(child);
    };
    strip(verifierDocument);
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(verifierDocument, null, 2));
    const callsBeforeMissingVerifier = (await readCalls()).length;
    const missingVerifier = await finishEtsy("etsy-ok", verifierStart.state);
    const missingVerifierText = await missingVerifier.text();
    assert.equal(missingVerifier.status, 400, missingVerifierText);
    assert.match(missingVerifierText, /Etsy wasn(?:'|&#39;)t connected/);
    assert.equal(missingVerifierText.includes(verifierStart.verifier), false);
    assert.equal((await readCalls()).length, callsBeforeMissingVerifier);
    const missingVerifierReplay = await finishEtsy("etsy-ok", verifierStart.state);
    assert.equal(missingVerifierReplay.status, 400);
    assert.match(await missingVerifierReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeMissingVerifier);

    const soonStart = await startEtsy();
    const soonCallback = await finishEtsy("etsy-soon", soonStart.state);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Etsy connected and token stored/);
    const soonAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(secondsUntil(soonAccount.tokenExpiresAt) > 60 && secondsUntil(soonAccount.tokenExpiresAt) < 180, soonAccount.tokenExpiresAt);

    await writeFile(mockMode, "keep-refresh\n");
    const kept = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    assert.equal(kept.status, 200, await kept.text());
    const keepCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(keepCalls.length, 1);
    assert.equal(keepCalls[0].clientId, KEYSTRING);
    assert.equal(keepCalls[0].refreshToken, SOON_REFRESH);
    assert.equal(keepCalls[0].codeVerifier, "");
    assert.equal(keepCalls[0].secretInBody, false);
    assert.equal(keepCalls[0].apiKey, "");
    const keptAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(keptAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(keptAccount.refreshCredential), SOON_REFRESH);
    assert.equal(keptAccount.status, "connected");
    assert.equal(keptAccount.needsReconnect, undefined);

    await writeFile(mockMode, "rotate\n");
    const rotated = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    assert.equal(rotated.status, 200, await rotated.text());
    const rotateCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(rotateCalls.length, 2);
    assert.equal(rotateCalls[1].refreshToken, SOON_REFRESH);
    assert.equal(rotateCalls[1].codeVerifier, "");
    const rotatedAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(rotatedAccount.credential), ROTATED_TOKEN);
    assert.equal(decryptCredential(rotatedAccount.refreshCredential), ROTATED_REFRESH);
    assert.equal(rotatedAccount.needsReconnect, undefined);

    await writeFile(mockMode, "fail\n");
    const stableAccess = decryptCredential(rotatedAccount.credential);
    const stableRefresh = decryptCredential(rotatedAccount.refreshCredential);
    const failed = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.equal(failedBody.connectionState?.needsReconnect, true);
    assert.match(failedBody.refreshError || "", /Etsy refresh rejected by synthetic provider/);
    assert.equal(child.exitCode, null, output.text);
    const failedAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), stableRefresh);
    assert.equal(failedAccount.needsReconnect, true);

    await writeFile(mockMode, "malformed\n");
    const malformed = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    assert.equal(malformed.status, 200, await malformed.text());
    assert.equal(child.exitCode, null, output.text);
    const malformedAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(malformedAccount.credential), stableAccess);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), stableRefresh);

    await writeFile(mockMode, "html\n");
    const htmlRefresh = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    const htmlRefreshText = await htmlRefresh.text();
    assert.equal(htmlRefresh.status, 200, htmlRefreshText);
    assert.equal(htmlRefreshText.includes("<img"), false);
    assert.equal(child.exitCode, null, output.text);
    const htmlAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(htmlAccount.credential), stableAccess);
    assert.equal(decryptCredential(htmlAccount.refreshCredential), stableRefresh);
    assert.equal(htmlAccount.needsReconnect, true);

    await writeFile(mockMode, "save-fail\n");
    await writeFile(saveFailure, "1\n");
    const saveFailed = await fetch(`${base}/api/oauth/etsy/status`, { headers: authHeaders });
    const saveFailedBody = await saveFailed.json();
    assert.equal(saveFailed.status, 200, JSON.stringify(saveFailedBody));
    assert.equal(saveFailedBody.connectionState?.needsReconnect, true);
    assert.match(saveFailedBody.refreshError || "", /could not be saved/);
    assert.equal(child.exitCode, null, output.text);
    const savedAccount = await storedEtsyAccount();
    assert.equal(decryptCredential(savedAccount.credential), stableAccess);
    assert.equal(decryptCredential(savedAccount.refreshCredential), stableRefresh);
    assert.ok(secondsUntil(savedAccount.tokenExpiresAt) > 60 && secondsUntil(savedAccount.tokenExpiresAt) < 180, savedAccount.tokenExpiresAt);
    assert.equal(savedAccount.needsReconnect, true);
    const savedDocument = JSON.stringify(await readDocument());
    assert.equal(savedDocument.includes(SAVE_FAIL_TOKEN), false);
    assert.equal(savedDocument.includes(SHARED_SECRET), false);
    assert.equal(savedDocument.includes(stableAccess), false);
    assert.equal(output.text.includes(stableRefresh), false);
    assert.equal(output.text.includes(SHARED_SECRET), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
