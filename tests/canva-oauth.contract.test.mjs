// Canva Connect OAuth checks. Runs the real Social Cues server with a fake Canva API.
// Does not call Canva or any other outside service.
// Run from the repository root: node --test tests/canva-oauth.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const serverSource = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
const CANONICAL_CALLBACK = "https://canva-dashboard.example.test/api/oauth/canva/callback";
const HOSTILE_APP_URL = "https://canva-dashboard.example.test/\"><img src=x onerror=alert(1)>";
const HOSTILE_CALLBACK = `${HOSTILE_APP_URL}/api/oauth/canva/callback`;
const ENCRYPTION_KEY = "canva-oauth-test-encryption-key";
const SESSION_SECRET = "canva-oauth-test-session-secret";
const CLIENT_ID = "canva-test-client-id";
const CLIENT_SECRET = "canva-test-client-secret";
const USER_ID = "oUCanvaUser1";
const ACCESS_TOKEN = "synthetic-canva-access-ok";
const REFRESH_TOKEN = "synthetic-canva-refresh-ok";
const NO_REFRESH_ACCESS = "synthetic-canva-access-no-refresh";
const SOON_TOKEN = "synthetic-canva-access-soon";
const SOON_REFRESH = "synthetic-canva-refresh-soon";
const REFRESHED_TOKEN = "synthetic-canva-access-refreshed";
const ROTATED_TOKEN = "synthetic-canva-access-rotated";
const ROTATED_REFRESH = "synthetic-canva-refresh-rotated";
const SAVE_FAIL_TOKEN = "synthetic-canva-access-save-fail";
const SCOPES = "asset:read design:meta:read design:content:read profile:read";
const FOUR_HOURS = 14400;
const SOON_SECONDS = 180;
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

function canvaAccounts(document) {
  return walkRecords(document, value => value.platform === "canva" && value.oauthProvider === "canva" && value.providerAccountId);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "CANVA_OAUTH_MOCK_LOG", "CANVA_OAUTH_MOCK_MODE", "CANVA_OAUTH_TEST_SAVE_FAILURE"].includes(name)) {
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

test("Canva redirect URI is canonical and PKCE stays on the server", () => {
  const redirect = block(serverSource, "function canvaRedirectUri()", "function youtubeRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(canvaPublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/canva\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  const authorize = block(serverSource, "function canvaOAuthUrl(", "function googleOAuthUrl(");
  assert.match(authorize, /code_challenge: challenge/);
  assert.match(authorize, /code_challenge_method: "S256"/);
  assert.match(authorize, /canvaBasicAuthorization|client secret is sent only/);
  assert.doesNotMatch(authorize, /code_verifier/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/canva/start"', 'url.pathname === "/api/oauth/canva/callback"');
  assert.match(start, /if \(!session\?\.user\) return html\(res, 401/);
  assert.match(start, /if \(!canvaClientId \|\| !canvaClientSecret\) return html\(res, 200, canvaOAuthSetupPage\(\)\)/);
  assert.match(start, /opaque: true/);
  assert.match(start, /codeVerifier: verifier/);
  assert.match(start, /codeChallenge\(verifier\)/);
  assert.doesNotMatch(start, /code_verifier: verifier/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const connect = block(serverSource, 'provider === "canva"', 'provider === "youtube"');
  assert.match(connect, /if \(!session\?\.user\) return json\(res, 401/);
  assert.match(connect, /if \(!canvaClientId \|\| !canvaClientSecret\)/);
  assert.match(connect, /opaque: true/);
  assert.match(connect, /codeVerifier: verifier/);
  assert.doesNotMatch(connect, /code_verifier: verifier/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/canva/callback"', 'url.pathname === "/api/oauth/youtube/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /oauthCancelledBody\("Canva"/);
  assert.match(callback, /oauthStateRejectedBody\("Canva"/);
  assert.match(callback, /oauthStateRejectedBody\("Canva", "canva"\)/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"Canva\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"Canva\""));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("No Canva code received"));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("oauthStateRejectedBody(\"Canva\""));
  const exchange = block(serverSource, "async function exchangeCanvaCode(", "async function exchangeGoogleOAuthCode(");
  assert.match(exchange, /code_verifier: verifier/);
  assert.match(exchange, /canvaBasicAuthorization\(\)/);
  assert.match(exchange, /application\/x-www-form-urlencoded/);
  assert.match(exchange, /readCanvaJson/);
  assert.match(exchange, /Canva token exchange returned no access token/);
  assert.match(exchange, /Canva token exchange returned an unusable expiry/);
  assert.match(exchange, /Canva token exchange returned an unusable response/);
  assert.match(exchange, /Canva did not return a provider account id/);
  assert.match(exchange, /canvaAccessTokenExpiresAt/);
  assert.doesNotMatch(exchange, /client_secret/);
  const refresh = block(serverSource, "async function noteCanvaRefreshFailure(", "async function usableXAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.match(refresh, /grant_type: "refresh_token"/);
  assert.match(refresh, /canvaBasicAuthorization\(\)/);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /restoreCanvaAccountSnapshot\(account, previous\)/);
  assert.match(refresh, /account\.needsReconnect = true/);
  assert.match(refresh, /account\.refreshError = message/);
  assert.doesNotMatch(refresh, /client_secret/);
  assert.doesNotMatch(refresh, /code_verifier/);
  assert.ok(refresh.indexOf("canvaAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  const worker = block(serverSource, "async function processTokenRefreshWorkerJob(", "async function processScheduledPublishWorkerJob(");
  assert.match(worker, /canva: refreshCanvaAccount/);
  assert.match(worker, /platform === "canva"/);
  assert.match(worker, /account\.refreshError = error\.message/);
  assert.match(serverSource, /supportedRefreshPlatforms = new Set\(\[[^\]]*"canva"/);
  assert.match(serverSource, /canva: 15/);
  assert.equal(serverSource.includes('"/api/oauth/canva/debug'), false);
  assert.equal(serverSource.includes('"/api/oauth/canva/diagnostic'), false);
  assert.equal(serverSource.includes('"/api/canva/debug'), false);
  const scopes = block(serverSource, "const canvaScopes = [", "const shopifyScopes = [");
  for (const scope of ["asset:read", "brandtemplate:meta:read", "brandtemplate:content:read", "design:meta:read", "design:content:read", "folder:read", "profile:read"]) {
    assert.match(scopes, new RegExp(`"${scope}"`));
  }
  for (const scope of ["asset:write", "design:content:write", "folder:write", "comment:read", "comment:write"]) {
    assert.doesNotMatch(scopes, new RegExp(`"${scope}"`));
  }
  assert.match(refresh, /canvaRefreshInFlight/);
  assert.match(serverSource, /function canvaRefreshLockKey/);
});

test("Canva OAuth fails closed until the client id and secret are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "canva-oauth-missing-"));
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
    cwd: repoRoot,
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: "http://127.0.0.1:9",
      CANVA_PUBLIC_APP_URL: HOSTILE_APP_URL,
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
    for (const route of ["/api/oauth/canva/start", "/api/oauth/connect-url?provider=canva"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const text = await start.text();
      assert.equal(start.status, 401, `${route} ${text}`);
      assert.equal(start.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes("<img"), false);
      assert.equal(text.includes("api.canva.com"), false);
      assert.equal(text.includes("www.canva.com"), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
    }
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Canva Setup Owner",
        email: `barton.cory.m+canva-missing-${Date.now()}@gmail.com`,
        password: "canva-oauth-password-2026",
        workspaceName: "Canva Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/canva/start`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 200, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /Canva Connect credentials needed/);
    assert.match(setupText, /CANVA_CLIENT_ID/);
    assert.match(setupText, /CANVA_CLIENT_SECRET/);
    assert.match(setupText, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(setupText.includes("<img"), false);
    assert.match(setupText, /\/api\/oauth\/canva\/callback/);
    assert.equal(setupText.includes("<img"), false);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("127.0.0.1:9"), false);
    assert.equal(setupText.includes("api.canva.com"), false);
    assert.equal(setupText.includes("www.canva.com"), false);
    assert.equal(setupText.includes(HOSTILE_CALLBACK), false, setupText);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=canva`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409);
    assert.equal(connectBody.ok, false);
    assert.deepEqual(connectBody.missingEnv, ["CANVA_CLIENT_ID", "CANVA_CLIENT_SECRET"]);
    assert.equal(connectBody.url, undefined);
    assert.equal(connectBody.redirectUri, HOSTILE_CALLBACK);
    assert.equal(JSON.stringify(connectBody).includes("api.canva.com"), false);
    assert.equal(JSON.stringify(connectBody).includes("www.canva.com"), false);
    assert.equal(JSON.stringify(connectBody).includes("attacker.example"), false);
    assert.equal(output.text.includes("api.canva.com"), false);
    assert.equal(output.text.includes("www.canva.com"), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Canva callback, server-side PKCE, refresh, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "canva-oauth-"));
  const mockLog = path.join(dataDir, "canva-mock.ndjson");
  const mockMode = path.join(dataDir, "canva-mock-mode.txt");
  const saveFailure = path.join(dataDir, "canva-save-failure.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "keep-refresh\n");
  await writeFile(saveFailure, "0\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.CANVA_OAUTH_MOCK_LOG || "";
const modePath = process.env.CANVA_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const secret = ${JSON.stringify(CLIENT_SECRET)};
const expectedBasic = "Basic " + Buffer.from(${JSON.stringify(`${CLIENT_ID}:${CLIENT_SECRET}`)}).toString("base64");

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
    if (target.hostname !== "api.canva.com") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    const contentType = headers.get("content-type") || "";
    const form = contentType.includes("application/x-www-form-urlencoded") ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    const bodyText = String(init.body || "");
    const authorization = headers.get("authorization") || "";
    await record({
      path: target.pathname,
      method,
      grantType: form.get("grant_type") || "",
      redirectUri: form.get("redirect_uri") || "",
      code: form.get("code") || "",
      codeVerifier: form.get("code_verifier") || "",
      refreshToken: form.get("refresh_token") || "",
      basicOk: authorization === expectedBasic,
      secretInBody: bodyText.includes(secret),
      secretInUrl: target.href.includes(secret),
      secretInAuthorizationLog: false
    });
    if (target.hostname === "www.canva.com") throw new Error("Canva authorize host must not be called by the server");
    if (target.pathname === "/rest/v1/oauth/token") {
      if (authorization !== expectedBasic) return jsonResponse({ error: "invalid_client", error_description: "unexpected client authentication" }, 401);
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      const grantType = form.get("grant_type") || "";
      if (grantType === "refresh_token") {
        if (mode === "fail") {
          await new Promise(resolve => setTimeout(resolve, 150));
          return jsonResponse({ error: "invalid_grant", error_description: "Canva refresh rejected by synthetic provider" }, 400);
        }
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (mode === "empty") return new Response("", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "bad-expiry") return jsonResponse(tokenBody("${ROTATED_TOKEN}", "", "nope"));
        if (mode === "save-fail") return jsonResponse(tokenBody("${SAVE_FAIL_TOKEN}", "${ROTATED_REFRESH}", ${SOON_SECONDS}));
        if (mode === "rotate") return jsonResponse(tokenBody("${ROTATED_TOKEN}", "${ROTATED_REFRESH}", ${SOON_SECONDS}));
        if (mode === "keep-refresh") {
          await new Promise(resolve => setTimeout(resolve, 150));
          return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "", ${SOON_SECONDS}));
        }
        return jsonResponse({ error: "invalid_request", error_description: "unexpected refresh mode" }, 400);
      }
      if (form.get("redirect_uri") !== "${CANONICAL_CALLBACK}") {
        return jsonResponse({ error: "invalid_grant", error_description: "redirect mismatch" }, 400);
      }
      const code = form.get("code") || "";
      if (!form.get("code_verifier")) return jsonResponse({ error: "invalid_request", error_description: "missing verifier" }, 400);
      if (code === "canva-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "canva-empty") return new Response("", { status: 200 });
      if (code === "canva-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "canva-array") return jsonResponse([]);
      if (code === "canva-no-token") return jsonResponse({ token_type: "Bearer", expires_in: ${FOUR_HOURS}, scope: "${SCOPES}" });
      if (code === "canva-html-error") return jsonResponse({ error: "invalid_request", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "canva-bad-expiry") return jsonResponse(tokenBody("synthetic-canva-access-bad-expiry", "synthetic-canva-refresh-bad", "nope"));
      if (code === "canva-zero-expiry") return jsonResponse(tokenBody("synthetic-canva-access-zero", "synthetic-canva-refresh-zero", 0));
      if (code === "canva-huge-expiry") return jsonResponse(tokenBody("synthetic-canva-access-huge", "synthetic-canva-refresh-huge", ${HUGE_SECONDS}));
      if (code === "canva-no-user") return jsonResponse(tokenBody("synthetic-canva-access-no-user", "synthetic-canva-refresh-no-user", ${FOUR_HOURS}));
      if (code === "canva-html-user") return jsonResponse(tokenBody("synthetic-canva-access-html-user", "synthetic-canva-refresh-html-user", ${FOUR_HOURS}));
      if (code === "canva-html-profile") return jsonResponse(tokenBody("synthetic-canva-access-html-profile", "synthetic-canva-refresh-html-profile", ${FOUR_HOURS}));
      if (code === "canva-no-refresh") return jsonResponse(tokenBody("${NO_REFRESH_ACCESS}", "", ${SOON_SECONDS}));
      if (code === "canva-soon") return jsonResponse(tokenBody("${SOON_TOKEN}", "${SOON_REFRESH}", ${SOON_SECONDS}));
      if (code === "canva-ok") return jsonResponse(tokenBody("${ACCESS_TOKEN}", "${REFRESH_TOKEN}", ${FOUR_HOURS}));
      return jsonResponse({ error: "invalid_request", error_description: "unknown synthetic code" }, 400);
    }
    if (target.pathname === "/rest/v1/users/me") {
      if (authorization.includes("synthetic-canva-access-html-user")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (authorization.includes("synthetic-canva-access-no-user")) return jsonResponse({});
      return jsonResponse({ team_user: { user_id: "${USER_ID}", team_id: "oBCanvaTeam1" } });
    }
    if (target.pathname === "/rest/v1/users/me/profile") {
      if (authorization.includes("synthetic-canva-access-html-profile") || authorization.includes("synthetic-canva-access-html-user")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      return jsonResponse({ profile: { display_name: "Social Cues Studio" } });
    }
    return jsonResponse({ error: "unexpected Canva path" }, 404);
  }
  return originalFetch(input, init);
};
`);
  const output = { text: "" };
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: repoRoot,
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: "http://127.0.0.1:9",
      CANVA_PUBLIC_APP_URL: "https://canva-dashboard.example.test",
      CANVA_CLIENT_ID: CLIENT_ID,
      CANVA_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      CANVA_OAUTH_MOCK_LOG: mockLog,
      CANVA_OAUTH_MOCK_MODE: mockMode,
      CANVA_OAUTH_TEST_SAVE_FAILURE: saveFailure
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

  async function storedCanvaAccount() {
    const accounts = canvaAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Canva account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const loggedOutStart = await fetch(`${base}/api/oauth/canva/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    assert.equal(loggedOutStart.headers.get("location"), null);
    const loggedOutConnect = await fetch(`${base}/api/oauth/connect-url?provider=canva`, { headers: hostileHeaders });
    assert.equal(loggedOutConnect.status, 401);
    assert.equal((await readCalls()).length, 0);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/canva/callback?code=canva-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /Canva wasn(?:'|&#39;)t connected/);
    assert.match(badText, /already used/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Canva Owner",
        email: `barton.cory.m+canva-oauth-${Date.now()}@gmail.com`,
        password: "canva-oauth-password-2026",
        workspaceName: "Canva OAuth Workspace"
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
        name: "Canva Other",
        email: `barton.cory.m+canva-oauth-other-${Date.now()}@gmail.com`,
        password: "canva-oauth-password-2026",
        workspaceName: "Canva Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startCanva(route = "/api/oauth/canva/start") {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      const isConnect = route.includes("connect-url");
      const bodyText = await start.text();
      assert.equal(start.status, isConnect ? 200 : 302, bodyText);
      const parsed = isConnect ? JSON.parse(bodyText) : null;
      const location = new URL(isConnect ? parsed.url : start.headers.get("location"));
      assert.equal(location.origin, "https://www.canva.com");
      assert.equal(location.pathname, "/api/oauth/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
      assert.equal(location.searchParams.get("response_type"), "code");
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      assert.match(location.searchParams.get("scope") || "", /design:meta:read/);
      assert.match(location.searchParams.get("scope") || "", /profile:read/);
      assert.match(location.searchParams.get("scope") || "", /design:content:read/);
      assert.doesNotMatch(location.searchParams.get("scope") || "", /design:content:write/);
      assert.doesNotMatch(location.searchParams.get("scope") || "", /asset:write/);
      assert.doesNotMatch(location.searchParams.get("scope") || "", /comment:write/);
      assert.equal(location.searchParams.has("code_verifier"), false);
      assert.equal(location.href.includes(CLIENT_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.equal(state.includes(ownerId), false);
      assert.equal(state.includes(CLIENT_SECRET), false);
      const document = await readDocument();
      const record = walkRecords(document, value => value.provider === "canva" && value.state === state && value.codeVerifier)[0];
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

    async function finishCanva(code, state, headers = authHeaders) {
      return fetch(`${base}/api/oauth/canva/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { headers, redirect: "manual" });
    }

    const connectStart = await startCanva("/api/oauth/connect-url?provider=canva");
    const directStart = await startCanva();
    assert.notEqual(connectStart.state, directStart.state);

    const missingRefreshStart = await startCanva();
    const callsBeforeMissing = (await readCalls()).length;
    const missingRefresh = await finishCanva("canva-no-refresh", missingRefreshStart.state);
    const missingText = await missingRefresh.text();
    assert.equal(missingRefresh.status, 200, missingText);
    assert.match(missingText, /Canva connected and token stored/);
    assert.equal(missingText.includes(NO_REFRESH_ACCESS), false);
    assert.equal(missingText.includes(missingRefreshStart.verifier), false);
    const missingAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(missingAccount.credential), NO_REFRESH_ACCESS);
    assert.equal(missingAccount.refreshCredential, undefined);
    const missingStatus = await fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders });
    const missingStatusBody = await missingStatus.json();
    assert.equal(missingStatus.status, 200, JSON.stringify(missingStatusBody));
    assert.equal(missingStatusBody.connectionState?.needsReconnect, true);
    assert.match(missingStatusBody.refreshError || "", /refresh token is missing/);
    const missingAfter = await storedCanvaAccount();
    assert.equal(decryptCredential(missingAfter.credential), NO_REFRESH_ACCESS);
    assert.equal(missingAfter.refreshCredential, undefined);
    assert.equal(missingAfter.needsReconnect, true);
    assert.match(missingAfter.refreshError || missingAfter.lastTokenError || "", /refresh token is missing/);
    assert.equal((await readCalls()).slice(callsBeforeMissing).some(call => call.grantType === "refresh_token"), false);

    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishCanva("canva-ok", directStart.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /Canva connected and token stored/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(CLIENT_SECRET), false);
    assert.equal(okText.includes(directStart.verifier), false);
    assert.equal(String(okCallback.headers.get("set-cookie") || "").includes(directStart.verifier), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /rest/v1/oauth/token",
      "GET /rest/v1/users/me",
      "GET /rest/v1/users/me/profile"
    ]);
    assert.equal(okCalls[0].redirectUri, CANONICAL_CALLBACK);
    assert.equal(okCalls[0].code, "canva-ok");
    assert.equal(okCalls[0].codeVerifier, directStart.verifier);
    assert.equal(okCalls[0].basicOk, true);
    assert.equal(okCalls[0].secretInBody, false);
    assert.equal(okCalls[0].secretInUrl, false);
    const stored = await storedCanvaAccount();
    assert.equal(stored.providerAccountId, USER_ID);
    assert.equal(stored.handle, "Social Cues Studio");
    assert.equal(stored.status, "connected");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(secondsUntil(stored.tokenExpiresAt) > FOUR_HOURS - 120 && secondsUntil(stored.tokenExpiresAt) < FOUR_HOURS + 30, stored.tokenExpiresAt);
    assert.equal(JSON.stringify(await readDocument()).includes(directStart.verifier), false);
    const status = await fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200, JSON.stringify(statusBody));
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.redirectUri, CANONICAL_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes(CLIENT_SECRET), false);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(statusBody).includes(directStart.verifier), false);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishCanva("canva-ok", directStart.state);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const loggedOutStartState = await startCanva();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOutCallback = await finishCanva("canva-ok", loggedOutStartState.state, hostileHeaders);
    const loggedOutText = await loggedOutCallback.text();
    assert.equal(loggedOutCallback.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishCanva("canva-ok", loggedOutStartState.state);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /Canva connected and token stored/);

    const wrongOwnerStart = await startCanva();
    const wrongOwner = await finishCanva("canva-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);
    assert.equal(wrongOwnerText.includes(wrongOwnerStart.verifier), false);

    for (const [code, pattern] of [
      ["canva-null", /wasn(?:'|&#39;)t connected/],
      ["canva-empty", /wasn(?:'|&#39;)t connected/],
      ["canva-html", /wasn(?:'|&#39;)t connected/],
      ["canva-array", /wasn(?:'|&#39;)t connected/],
      ["canva-no-token", /wasn(?:'|&#39;)t connected/],
      ["canva-html-error", /wasn(?:'|&#39;)t connected/],
      ["canva-bad-expiry", /wasn(?:'|&#39;)t connected/],
      ["canva-zero-expiry", /wasn(?:'|&#39;)t connected/],
      ["canva-huge-expiry", /wasn(?:'|&#39;)t connected/],
      ["canva-no-user", /wasn(?:'|&#39;)t connected/],
      ["canva-html-user", /wasn(?:'|&#39;)t connected/],
      ["canva-html-profile", /Canva connected and token stored/]
    ]) {
      const attempt = await startCanva();
      const response = await finishCanva(code, attempt.state);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}`);
      assert.match(text, pattern, `${code}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</div>"))}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(text.includes(attempt.verifier), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-canva-access-bad-expiry",
      "synthetic-canva-access-zero",
      "synthetic-canva-access-huge",
      "synthetic-canva-access-no-user",
      "synthetic-canva-access-html-user",
      CLIENT_SECRET
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    const cancelledStart = await startCanva();
    const cancelledResponse = await fetch(`${base}/api/oauth/canva/callback?error=access_denied&error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelledStart.state)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /Canva wasn(?:'|&#39;)t connected/);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes("onerror"), false);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes(cancelledStart.verifier), false);
    const cancelledMatches = walkRecords(await readDocument(), value => value.provider === "canva" && value.state === cancelledStart.state);
    assert.equal(cancelledMatches.some(item => item.ownerUserId), false);
    assert.equal(cancelledMatches.some(item => item.codeVerifier), false);
    assert.equal(cancelledMatches.some(item => item.expiresAt && !item.ownerUserId), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishCanva("canva-ok", cancelledStart.state);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const providerErrorStart = await startCanva();
    const providerError = await fetch(`${base}/api/oauth/canva/callback?error=access_denied&error_description=${encodeURIComponent("provider said <b>no</b>")}&state=${encodeURIComponent(providerErrorStart.state)}`, {
      headers: authHeaders
    });
    const providerErrorText = await providerError.text();
    assert.match(providerErrorText, /Canva wasn(?:'|&#39;)t connected/);
    assert.equal(providerErrorText.includes("provider said"), false);
    assert.equal(providerErrorText.includes("<b>"), false);
    const providerErrorReplay = await finishCanva("canva-ok", providerErrorStart.state);
    assert.equal(providerErrorReplay.status, 400);
    assert.match(await providerErrorReplay.text(), /already used/);

    const missingCodeStart = await startCanva();
    const missingCodeResponse = await fetch(`${base}/api/oauth/canva/callback?state=${encodeURIComponent(missingCodeStart.state)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No Canva code received/);
    const missingCodeReplay = await finishCanva("canva-ok", missingCodeStart.state);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);

    const verifierStart = await startCanva();
    const verifierDocument = await readDocument();
    const strip = value => {
      if (!value || typeof value !== "object") return;
      if (value.state === verifierStart.state && Object.prototype.hasOwnProperty.call(value, "codeVerifier")) delete value.codeVerifier;
      for (const child of Object.values(value)) strip(child);
    };
    strip(verifierDocument);
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(verifierDocument, null, 2));
    const callsBeforeMissingVerifier = (await readCalls()).length;
    const missingVerifier = await finishCanva("canva-ok", verifierStart.state);
    const missingVerifierText = await missingVerifier.text();
    assert.equal(missingVerifier.status, 400, missingVerifierText);
    assert.match(missingVerifierText, /Canva wasn(?:'|&#39;)t connected/);
    assert.equal(missingVerifierText.includes(verifierStart.verifier), false);
    assert.equal((await readCalls()).length, callsBeforeMissingVerifier);
    const missingVerifierReplay = await finishCanva("canva-ok", verifierStart.state);
    assert.equal(missingVerifierReplay.status, 400);
    assert.match(await missingVerifierReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeMissingVerifier);

    const soonStart = await startCanva();
    const soonCallback = await finishCanva("canva-soon", soonStart.state);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Canva connected and token stored/);
    const soonAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(secondsUntil(soonAccount.tokenExpiresAt) > 60 && secondsUntil(soonAccount.tokenExpiresAt) < SOON_SECONDS + 30, soonAccount.tokenExpiresAt);

    await writeFile(mockMode, "keep-refresh\n");
    const [kept, keptAgain] = await Promise.all([
      fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders }),
      fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders })
    ]);
    assert.equal(kept.status, 200, await kept.text());
    assert.equal(keptAgain.status, 200, await keptAgain.text());
    const keepCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(keepCalls.length, 1);
    assert.equal(keepCalls[0].refreshToken, SOON_REFRESH);
    assert.equal(keepCalls[0].codeVerifier, "");
    assert.equal(keepCalls[0].basicOk, true);
    assert.equal(keepCalls[0].secretInBody, false);
    const keptAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(keptAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(keptAccount.refreshCredential), SOON_REFRESH);
    assert.equal(keptAccount.status, "connected");
    assert.equal(keptAccount.needsReconnect, undefined);

    await writeFile(mockMode, "rotate\n");
    const rotated = await fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders });
    assert.equal(rotated.status, 200, await rotated.text());
    const rotateCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(rotateCalls.length, 2);
    assert.equal(rotateCalls[1].refreshToken, SOON_REFRESH);
    assert.equal(rotateCalls[1].codeVerifier, "");
    const rotatedAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(rotatedAccount.credential), ROTATED_TOKEN);
    assert.equal(decryptCredential(rotatedAccount.refreshCredential), ROTATED_REFRESH);
    assert.equal(rotatedAccount.needsReconnect, undefined);

    await writeFile(mockMode, "fail\n");
    const stableAccess = decryptCredential(rotatedAccount.credential);
    const stableRefresh = decryptCredential(rotatedAccount.refreshCredential);
    const failCallsBefore = (await readCalls()).filter(call => call.grantType === "refresh_token").length;
    const [failed, failedAgain] = await Promise.all([
      fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders }),
      fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders })
    ]);
    const failedBody = await failed.json();
    const failedAgainBody = await failedAgain.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.equal(failedAgain.status, 200, JSON.stringify(failedAgainBody));
    assert.equal(failedBody.connectionState?.needsReconnect, true);
    assert.equal(failedAgainBody.connectionState?.needsReconnect, true);
    assert.match(failedBody.refreshError || "", /Canva refresh rejected by synthetic provider/);
    assert.match(failedAgainBody.refreshError || "", /Canva refresh rejected by synthetic provider/);
    assert.equal((await readCalls()).filter(call => call.grantType === "refresh_token").length, failCallsBefore + 1);
    const failedAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), stableRefresh);
    assert.equal(failedAccount.needsReconnect, true);

    assert.equal(child.exitCode, null, output.text);

    await writeFile(mockMode, "malformed\n");
    const malformed = await fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders });
    assert.equal(malformed.status, 200, await malformed.text());
    assert.equal(child.exitCode, null, output.text);
    const malformedAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(malformedAccount.credential), stableAccess);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), stableRefresh);

    await writeFile(mockMode, "html\n");
    const htmlRefresh = await fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders });
    const htmlRefreshText = await htmlRefresh.text();
    assert.equal(htmlRefresh.status, 200, htmlRefreshText);
    assert.equal(htmlRefreshText.includes("<img"), false);
    assert.equal(child.exitCode, null, output.text);
    const htmlAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(htmlAccount.credential), stableAccess);
    assert.equal(decryptCredential(htmlAccount.refreshCredential), stableRefresh);
    assert.equal(htmlAccount.needsReconnect, true);

    await writeFile(mockMode, "save-fail\n");
    await writeFile(saveFailure, "1\n");
    const saveFailed = await fetch(`${base}/api/oauth/canva/status`, { headers: authHeaders });
    const saveFailedBody = await saveFailed.json();
    assert.equal(saveFailed.status, 200, JSON.stringify(saveFailedBody));
    assert.equal(saveFailedBody.connectionState?.needsReconnect, true);
    assert.match(saveFailedBody.refreshError || "", /could not be saved/);
    assert.equal(child.exitCode, null, output.text);
    const savedAccount = await storedCanvaAccount();
    assert.equal(decryptCredential(savedAccount.credential), stableAccess);
    assert.equal(decryptCredential(savedAccount.refreshCredential), stableRefresh);
    assert.ok(secondsUntil(savedAccount.tokenExpiresAt) > 30 && secondsUntil(savedAccount.tokenExpiresAt) < SOON_SECONDS + 30, savedAccount.tokenExpiresAt);
    assert.equal(savedAccount.needsReconnect, true);
    const savedDocument = JSON.stringify(await readDocument());
    assert.equal(savedDocument.includes(SAVE_FAIL_TOKEN), false);
    assert.equal(savedDocument.includes(CLIENT_SECRET), false);
    assert.equal(savedDocument.includes(stableAccess), false);
    assert.equal(output.text.includes(stableRefresh), false);
    assert.equal(output.text.includes(CLIENT_SECRET), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
