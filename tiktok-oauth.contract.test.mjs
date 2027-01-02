// TikTok OAuth checks. Runs the real Social Cues server with a fake TikTok API.
// Does not call TikTok or any other outside service.
// Run from the repository root: node --test tiktok-oauth.contract.test.mjs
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
const CANONICAL_TIKTOK_CALLBACK = "https://socialcuesapp.com/api/oauth/tiktok/callback";
const TIKTOK_PUBLIC_CALLBACK = "https://tt-dashboard.example.test/api/oauth/tiktok/callback";
const ENCRYPTION_KEY = "tiktok-oauth-test-encryption-key";
const SESSION_SECRET = "tiktok-oauth-test-session-secret";
const CLIENT_KEY = "tt-oauth-test-client-key";
const CLIENT_SECRET = "tt-oauth-test-client-secret";
const ACCESS_TOKEN = "synthetic-tt-access-ok";
const REFRESH_TOKEN = "synthetic-tt-refresh-ok";
const SOON_TOKEN = "synthetic-tt-access-soon";
const SOON_REFRESH = "synthetic-tt-refresh-soon";
const REFRESHED_TOKEN = "synthetic-tt-access-refreshed";
const OPEN_ID = "tt-open-1000001";
const SUBMISSION_ID = "v_pub_url~submission-only";
const ECHO_ID = "v_pub_url~echoed-submission";
const PUBLIC_SUBMISSION_ID = "v_pub_url~submission-public";
const PUBLIC_POST_ID = "7123456789012345678";
const DAY_SECONDS = 24 * 60 * 60;
const SOON_SECONDS = 2 * 60 * 60;
const REFRESH_SECONDS = 365 * 24 * 60 * 60;

function block(source, start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.ok(startAt >= 0 && endAt > startAt, `source block not found: ${start}`);
  return source.slice(startAt, endAt);
}

function hoursUntil(iso) {
  return (Date.parse(iso) - Date.now()) / (60 * 60 * 1000);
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

function signedOAuthState(payload, secret = SESSION_SECRET) {
  const sig = crypto.createHmac("sha256", secret).update(JSON.stringify(payload)).digest("base64url");
  return Buffer.from(JSON.stringify({ ...payload, sig })).toString("base64url");
}

function walkRecords(document, key, provider = "") {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value[key])) {
      for (const item of value[key]) {
        if (!provider || item?.provider === provider) found.push(item);
      }
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(document);
  return found;
}

function tiktokAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "tiktok" && value.oauthProvider === "tiktok" && value.providerAccountId) found.push(value);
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
    if (/^(?:META|FACEBOOK|INSTAGRAM|THREADS|X_|TWITTER|TIKTOK|PINTEREST|CANVA|SHOPIFY|ETSY|LINKEDIN|PATREON|TWITCH|GOOGLE|YOUTUBE|DISCORD|MANYCHAT|ELEVENLABS|REDDIT|OPENAI|STRIPE|SUPABASE|SENTRY|VERCEL|VAPID|RESEND)_/i.test(name)
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "TIKTOK_OAUTH_MOCK_LOG", "TIKTOK_OAUTH_MOCK_MODE"].includes(name)) {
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

test("TikTok redirect URI is canonical, state is owner-bound, and Web Login Kit does not use PKCE", () => {
  const redirect = block(serverSource, "function tiktokRedirectUri()", "function pinterestRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(tiktokPublicAppUrl\)/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl|req\.headers/);
  assert.match(serverSource, /const tiktokProductionPublicAppUrl = \(process\.env\.TIKTOK_PUBLIC_APP_URL \|\| process\.env\.tiktok_public_app_url \|\| publicAppUrl\)/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/tiktok/callback"', 'url.pathname === "/api/oauth/pinterest/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /if \(error \|\| !code\)/);
  assert.match(callback, /await saveModel\(sharedModel\)/);
  assert.match(callback, /<h1>TikTok connection stopped<\/h1><p>\$\{escapeHtml\(error\)\}<\/p>/);
  assert.match(callback, /<h1>TikTok OAuth state rejected<\/h1><p>\$\{escapeHtml\(stateCheck\.error\)\}<\/p>/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/tiktok/start"', 'url.pathname === "/api/oauth/tiktok/callback"');
  assert.match(start, /\/api\/oauth\/short-video\/start/);
  assert.match(start, /opaque: true/);
  assert.match(start, /TIKTOK_CLIENT_KEY/);
  assert.match(start, /TIKTOK_CLIENT_SECRET/);
  assert.match(start, /escapeHtml\(redirectUri\)|safeRedirect/);
  const authorize = block(serverSource, "function tiktokOAuthUrl(", "function pinterestOAuthUrl(");
  assert.match(authorize, /Web Login Kit v2/);
  assert.doesNotMatch(authorize, /code_challenge:|code_verifier:/);
  assert.doesNotMatch(authorize, /params\.set\("code_/);
  const exchange = block(serverSource, "async function exchangeTikTokCode(", "async function exchangePinterestCode(");
  assert.doesNotMatch(exchange, /code_verifier/);
  assert.match(exchange, /TikTok token exchange returned no access token/);
  assert.match(exchange, /TikTok token exchange returned an unusable expiry/);
  assert.match(exchange, /TikTok token exchange returned an unusable refresh expiry/);
  assert.match(exchange, /TikTok user info did not return a provider account id/);
  const refresh = block(serverSource, "function restoreTikTokAccountSnapshot(", "async function verifyTikTokAccount(");
  assert.match(refresh, /account\.credential = previous\.credential/);
  assert.match(refresh, /restoreTikTokAccountSnapshot\(account, previous\)/);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.equal(refresh.includes("delete account.credential"), false);
  const receipt = block(serverSource, "function tiktokConfirmedPublicPostId(", "function tiktokPublishReceipt(");
  assert.match(receipt, /publicaly_available_post_id/);
  assert.match(receipt, /id === submission/);
  const postId = block(serverSource, "function providerPostIdFromResult(", "async function submitTikTokHostedMedia(");
  assert.doesNotMatch(postId, /response\?\.data\?\.publish_id/);
  assert.match(serverSource, /TikTok publish completed without a public post id/);
});

test("TikTok Login fails closed until the client key and secret are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "tiktok-oauth-missing-"));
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
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const hostileHeaders = {
    "x-forwarded-host": "attacker.example",
    "x-forwarded-proto": "https",
    host: "attacker.example"
  };
  try {
    await waitForServer(base, child, () => output.text);
    for (const route of ["/api/oauth/tiktok/start", "/api/oauth/short-video/start"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const startText = await start.text();
      assert.equal(start.status, 200, startText);
      assert.match(startText, /TikTok client key needed/);
      assert.match(startText, /TIKTOK_CLIENT_KEY/);
      assert.match(startText, /TIKTOK_CLIENT_SECRET/);
      assert.match(startText, new RegExp(CANONICAL_TIKTOK_CALLBACK.replace(/[.]/g, "\\.")));
      assert.equal(startText.includes("attacker.example"), false);
      assert.equal(startText.includes("127.0.0.1:9"), false);
    }
    const diagnostic = await fetch(`${base}/api/oauth/tiktok/diagnostic`, { headers: hostileHeaders });
    assert.equal(diagnostic.status, 401);
    const debugStart = await fetch(`${base}/api/oauth/tiktok/debug-start`, { headers: hostileHeaders });
    assert.equal(debugStart.status, 401);
    assert.equal(child.exitCode, null);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("TikTok callback, refresh, rejected state, and publish receipts stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "tiktok-oauth-"));
  const mockLog = path.join(dataDir, "tiktok-mock.ndjson");
  const mockMode = path.join(dataDir, "tiktok-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "keep-refresh\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.TIKTOK_OAUTH_MOCK_LOG || "";
const modePath = process.env.TIKTOK_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const openId = "${OPEN_ID}";
const submissionId = "${SUBMISSION_ID}";
const echoId = "${ECHO_ID}";
const publicSubmissionId = "${PUBLIC_SUBMISSION_ID}";
const publicPostId = "${PUBLIC_POST_ID}";

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function tokenBody(accessToken, refreshToken, expiresIn, refreshExpiresIn = ${REFRESH_SECONDS}) {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: expiresIn,
    refresh_expires_in: refreshExpiresIn,
    open_id: openId,
    scope: "user.info.basic",
    token_type: "Bearer"
  };
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "open.tiktokapis.com" && target.hostname !== "www.tiktok.com") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const contentType = String(init.headers?.["Content-Type"] || init.headers?.["content-type"] || "");
    const form = contentType.includes("application/x-www-form-urlencoded") ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    const jsonBody = contentType.includes("application/json") ? JSON.parse(String(init.body || "{}")) : {};
    await record({
      path: target.pathname,
      method,
      grantType: form.get("grant_type") || "",
      redirectUri: form.get("redirect_uri") || "",
      code: form.get("code") || "",
      codeVerifier: form.get("code_verifier") || "",
      publishId: jsonBody.publish_id || ""
    });
    if (target.hostname === "www.tiktok.com") {
      throw new Error("TikTok authorize host must not be called by the server");
    }
    if (target.pathname === "/v2/oauth/token/") {
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      const grantType = form.get("grant_type") || "";
      if (grantType === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "invalid_grant", error_description: "TikTok refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (mode === "keep-refresh") {
          return jsonResponse({
            access_token: "${REFRESHED_TOKEN}",
            expires_in: ${SOON_SECONDS},
            open_id: openId,
            scope: "user.info.basic",
            token_type: "Bearer"
          });
        }
        return jsonResponse({ error: "unexpected refresh mode", error_description: mode }, 400);
      }
      if (form.get("redirect_uri") !== "${TIKTOK_PUBLIC_CALLBACK}") {
        return jsonResponse({ error: "invalid_request", error_description: "redirect mismatch" }, 400);
      }
      const code = form.get("code") || "";
      if (code === "tt-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "tt-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "tt-no-token") return jsonResponse({ open_id: openId, scope: "user.info.basic" });
      if (code === "tt-html-error") return jsonResponse({ error: "invalid_grant", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "tt-bad-expiry") return jsonResponse(tokenBody("synthetic-tt-access-bad-expiry", "synthetic-tt-refresh-bad", "nope"));
      if (code === "tt-zero-expiry") return jsonResponse(tokenBody("synthetic-tt-access-zero", "synthetic-tt-refresh-zero", 0));
      if (code === "tt-huge-expiry") return jsonResponse(tokenBody("synthetic-tt-access-huge", "synthetic-tt-refresh-huge", ${DAY_SECONDS} * 1000));
      if (code === "tt-bad-refresh-expiry") return jsonResponse(tokenBody("synthetic-tt-access-bad-refresh", "synthetic-tt-refresh-bad-refresh", ${DAY_SECONDS}, "nope"));
      if (code === "tt-no-user") return jsonResponse(tokenBody("synthetic-tt-access-no-user", "synthetic-tt-refresh-no-user", ${DAY_SECONDS}));
      if (code === "tt-soon") {
        return jsonResponse({
          data: tokenBody("${SOON_TOKEN}", "${SOON_REFRESH}", ${SOON_SECONDS}),
          error: { code: "ok", message: "", log_id: "synthetic-log" }
        });
      }
      if (code === "tt-ok") return jsonResponse(tokenBody("${ACCESS_TOKEN}", "${REFRESH_TOKEN}", ${DAY_SECONDS}));
      return jsonResponse({ error: "invalid_grant", error_description: "unknown synthetic code" }, 400);
    }
    if (target.pathname === "/v2/user/info/") {
      const authorization = String(init.headers?.Authorization || init.headers?.authorization || "");
      if (authorization.includes("synthetic-tt-access-no-user")) return jsonResponse({ data: { user: {} }, error: { code: "ok", message: "", log_id: "synthetic-log" } });
      if (!authorization) return jsonResponse({ error: { code: "access_token_invalid", message: "missing token", log_id: "synthetic-log" } }, 401);
      return jsonResponse({
        data: { user: { open_id: openId, union_id: "union-synthetic", display_name: "Social Cues", avatar_url: "" } },
        error: { code: "ok", message: "", log_id: "synthetic-log" }
      });
    }
    if (target.pathname === "/v2/post/publish/video/init/" || target.pathname === "/v2/post/publish/inbox/video/init/" || target.pathname === "/v2/post/publish/content/init/") {
      return jsonResponse({ data: { publish_id: submissionId }, error: { code: "ok", message: "", log_id: "synthetic-log" } });
    }
    if (target.pathname === "/v2/post/publish/status/fetch/") {
      const publishId = jsonBody.publish_id || "";
      if (publishId === echoId) {
        return jsonResponse({
          data: { status: "PUBLISH_COMPLETE", publish_id: echoId, publicaly_available_post_id: [echoId] },
          error: { code: "ok", message: "", log_id: "synthetic-log" }
        });
      }
      if (publishId === publicSubmissionId) {
        return jsonResponse({
          data: { status: "PUBLISH_COMPLETE", publish_id: publicSubmissionId, publicaly_available_post_id: [publicPostId] },
          error: { code: "ok", message: "", log_id: "synthetic-log" }
        });
      }
      return jsonResponse({
        data: { status: "PUBLISH_COMPLETE", publish_id: publishId || submissionId },
        error: { code: "ok", message: "", log_id: "synthetic-log" }
      });
    }
    return jsonResponse({ error: { code: "invalid_path", message: "unexpected TikTok path", log_id: "synthetic-log" } }, 404);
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
      TIKTOK_PUBLIC_APP_URL: "https://tt-dashboard.example.test",
      TIKTOK_CLIENT_KEY: CLIENT_KEY,
      TIKTOK_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      TIKTOK_OAUTH_MOCK_LOG: mockLog,
      TIKTOK_OAUTH_MOCK_MODE: mockMode
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const hostileHeaders = {
    "x-forwarded-host": "attacker.example",
    "x-forwarded-proto": "http",
    host: "attacker.example"
  };

  async function readCalls() {
    try {
      const text = await readFile(mockLog, "utf8");
      return text.split("\n").filter(Boolean).map(line => JSON.parse(line));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }

  async function readDocument() {
    return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
  }

  async function storedTikTokAccount() {
    const accounts = tiktokAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "TikTok account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const loggedOutStart = await fetch(`${base}/api/oauth/tiktok/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    const loggedOutAlias = await fetch(`${base}/api/oauth/short-video/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutAlias.status, 401);
    const loggedOutDiagnostic = await fetch(`${base}/api/oauth/tiktok/diagnostic`, { headers: hostileHeaders });
    assert.equal(loggedOutDiagnostic.status, 401);
    const loggedOutDebug = await fetch(`${base}/api/oauth/tiktok/debug-start`, { headers: hostileHeaders });
    assert.equal(loggedOutDebug.status, 401);
    assert.equal((await loggedOutDebug.text()).includes(CLIENT_SECRET), false);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/tiktok/callback?code=tt-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /<h1>TikTok OAuth state rejected<\/h1><p>OAuth state was not issued by this backend or was already used\.<\/p>/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "TikTok Owner",
        email: `barton.cory.m+tt-oauth-${Date.now()}@gmail.com`,
        password: "tt-oauth-password-2026",
        workspaceName: "TikTok OAuth Workspace"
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
        name: "TikTok Other",
        email: `barton.cory.m+tt-oauth-other-${Date.now()}@gmail.com`,
        password: "tt-oauth-password-2026",
        workspaceName: "TikTok Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startTikTok(route = "/api/oauth/tiktok/start") {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      assert.equal(start.status, 302, await start.text());
      const location = new URL(start.headers.get("location"));
      assert.equal(location.hostname, "www.tiktok.com");
      assert.equal(location.pathname, "/v2/auth/authorize/");
      assert.equal(location.searchParams.get("redirect_uri"), TIKTOK_PUBLIC_CALLBACK);
      assert.equal(location.searchParams.get("client_key"), CLIENT_KEY);
      assert.equal(location.searchParams.get("response_type"), "code");
      assert.equal(location.searchParams.has("code_challenge"), false);
      assert.equal(location.searchParams.has("code_verifier"), false);
      assert.equal(location.href.includes(CLIENT_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.equal(state.includes(ownerId), false);
      const document = await readDocument();
      const record = walkRecords(document, "oauthStates", "tiktok").find(item => item.state === state);
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.redirectUri, TIKTOK_PUBLIC_CALLBACK);
      assert.equal(record?.codeVerifier, undefined);
      return { state, location, record };
    }

    async function finishTikTok(code, state, headers = authHeaders, extra = "") {
      return fetch(`${base}/api/oauth/tiktok/callback?${extra}code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
        headers
      });
    }

    const alias = await startTikTok("/api/oauth/short-video/start");
    assert.equal(alias.location.searchParams.get("redirect_uri"), TIKTOK_PUBLIC_CALLBACK);
    const aliasCancel = await fetch(`${base}/api/oauth/tiktok/callback?error=access_denied&error_description=cancelled&state=${encodeURIComponent(alias.state)}`, {
      headers: authHeaders
    });
    assert.equal(aliasCancel.status, 200);
    assert.match(await aliasCancel.text(), /TikTok connection stopped/);

    const started = await startTikTok();
    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishTikTok("tt-ok", started.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /TikTok connected/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(CLIENT_SECRET), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /v2/oauth/token/",
      "GET /v2/user/info/"
    ]);
    assert.equal(okCalls[0].redirectUri, TIKTOK_PUBLIC_CALLBACK);
    assert.equal(okCalls[0].code, "tt-ok");
    assert.equal(okCalls[0].codeVerifier, "");
    const stored = await storedTikTokAccount();
    assert.equal(stored.providerAccountId, OPEN_ID);
    assert.equal(stored.displayName, "Social Cues");
    assert.equal(stored.status, "connected");
    assert.equal(stored.oauthProvider, "tiktok");
    assert.equal(stored.credential?.alg, "aes-256-gcm");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(hoursUntil(stored.tokenExpiresAt) > 23 && hoursUntil(stored.tokenExpiresAt) < 25, stored.tokenExpiresAt);
    assert.ok(stored.scopes.includes("user.info.basic"));
    assert.equal(JSON.stringify(await readDocument()).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(await readDocument()).includes(CLIENT_SECRET), false);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishTikTok("tt-ok", started.state);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /OAuth state was already used\. Start the connection again\./);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const publishHeaders = { ...authHeaders, "Content-Type": "application/json" };
    const published = await fetch(`${base}/api/tiktok/publish`, {
      method: "POST",
      headers: publishHeaders,
      body: JSON.stringify({
        live: true,
        mode: "direct",
        caption: "Synthetic TikTok caption",
        videoUrl: "https://media.example.test/synthetic.mp4",
        privacyLevel: "SELF_ONLY",
        musicUsageConfirmed: true
      })
    });
    const publishedBody = await published.json();
    assert.equal(published.status, 200, JSON.stringify(publishedBody));
    assert.equal(publishedBody.publishId, SUBMISSION_ID);
    assert.equal(publishedBody.publicPostId, null);
    assert.equal(publishedBody.postId, null);
    assert.equal(publishedBody.providerPostId, null);
    assert.equal(publishedBody.publishedUrl, null);
    assert.equal(publishedBody.submissionOnly, true);
    const submissionAccount = await storedTikTokAccount();
    const submissionReceipts = submissionAccount.tiktokPublishReceipts || [];
    const submissionReceipt = submissionReceipts.find(row => row.publishId === SUBMISSION_ID);
    assert.ok(submissionReceipt, "submission receipt was not stored");
    assert.equal(submissionReceipt.publicPostId, "");
    assert.equal(submissionReceipt.postId, "");
    assert.equal(submissionReceipt.providerPostId, "");
    assert.equal(submissionReceipt.publishedUrl, "");

    const pendingStatus = await fetch(`${base}/api/tiktok/publish/status`, {
      method: "POST",
      headers: publishHeaders,
      body: JSON.stringify({ publishId: SUBMISSION_ID })
    });
    const pendingBody = await pendingStatus.json();
    assert.equal(pendingStatus.status, 200, JSON.stringify(pendingBody));
    assert.equal(pendingBody.publishId, SUBMISSION_ID);
    assert.equal(pendingBody.publicPostId, null);
    assert.equal(pendingBody.postId, null);
    assert.equal(pendingBody.providerPostId, null);
    assert.equal(pendingBody.publishedUrl, null);
    const pendingReceipt = ((await storedTikTokAccount()).tiktokPublishReceipts || []).find(row => row.publishId === SUBMISSION_ID && row.providerStatus === "PUBLISH_COMPLETE");
    assert.ok(pendingReceipt);
    assert.equal(pendingReceipt.publicPostId, "");
    assert.equal(pendingReceipt.postId, "");
    assert.equal(pendingReceipt.providerPostId, "");

    const echoed = await fetch(`${base}/api/tiktok/publish/status`, {
      method: "POST",
      headers: publishHeaders,
      body: JSON.stringify({ publish_id: ECHO_ID })
    });
    const echoedBody = await echoed.json();
    assert.equal(echoed.status, 200, JSON.stringify(echoedBody));
    assert.equal(echoedBody.publishId, ECHO_ID);
    assert.equal(echoedBody.publicPostId, null);
    assert.equal(echoedBody.postId, null);
    const echoedReceipt = ((await storedTikTokAccount()).tiktokPublishReceipts || []).find(row => row.publishId === ECHO_ID);
    assert.ok(echoedReceipt);
    assert.equal(echoedReceipt.publicPostId, "");
    assert.equal(echoedReceipt.providerPostId, "");
    assert.equal(echoedReceipt.publishedUrl, "");

    const confirmed = await fetch(`${base}/api/tiktok/publish/status`, {
      method: "POST",
      headers: publishHeaders,
      body: JSON.stringify({ publishId: PUBLIC_SUBMISSION_ID })
    });
    const confirmedBody = await confirmed.json();
    assert.equal(confirmed.status, 200, JSON.stringify(confirmedBody));
    assert.equal(confirmedBody.publishId, PUBLIC_SUBMISSION_ID);
    assert.equal(confirmedBody.publicPostId, PUBLIC_POST_ID);
    assert.equal(confirmedBody.postId, PUBLIC_POST_ID);
    assert.equal(confirmedBody.providerPostId, PUBLIC_POST_ID);
    assert.notEqual(confirmedBody.publicPostId, confirmedBody.publishId);
    const confirmedReceipt = ((await storedTikTokAccount()).tiktokPublishReceipts || []).find(row => row.publishId === PUBLIC_SUBMISSION_ID);
    assert.ok(confirmedReceipt);
    assert.equal(confirmedReceipt.publicPostId, PUBLIC_POST_ID);
    assert.equal(confirmedReceipt.postId, PUBLIC_POST_ID);
    assert.equal(confirmedReceipt.providerPostId, PUBLIC_POST_ID);
    assert.notEqual(confirmedReceipt.providerPostId, PUBLIC_SUBMISSION_ID);

    const loggedOut = await startTikTok();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOutCallback = await finishTikTok("tt-ok", loggedOut.state, hostileHeaders);
    const loggedOutText = await loggedOutCallback.text();
    assert.equal(loggedOutCallback.status, 400);
    assert.match(loggedOutText, /Sign in to the same Social Cues account/);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishTikTok("tt-ok", loggedOut.state);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /TikTok connected/);

    const wrongOwnerStart = await startTikTok();
    const wrongOwner = await finishTikTok("tt-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /different signed-in Social Cues user/);

    const signedMisuse = signedOAuthState({
      provider: "tiktok",
      platform: "tiktok",
      nonce: "forged-nonce",
      ownerUserId: ownerId,
      userId: ownerId,
      redirectUri: "https://attacker.example/api/oauth/tiktok/callback",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    });
    const signedCallback = await finishTikTok("tt-ok", signedMisuse);
    const signedText = await signedCallback.text();
    assert.equal(signedCallback.status, 400);
    assert.match(signedText, /OAuth state was not issued by this backend or was already used/);
    assert.equal(JSON.stringify(await readCalls()).includes("attacker.example"), false);

    for (const [code, pattern] of [
      ["tt-null", /unusable response/],
      ["tt-html", /unusable response/],
      ["tt-no-token", /returned no access token/],
      ["tt-html-error", /&lt;img src=x onerror=alert\(1\)&gt;/],
      ["tt-bad-expiry", /unusable expiry/],
      ["tt-zero-expiry", /unusable expiry/],
      ["tt-huge-expiry", /unusable expiry/],
      ["tt-bad-refresh-expiry", /unusable refresh expiry/],
      ["tt-no-user", /provider account id/]
    ]) {
      const attempt = await startTikTok();
      const response = await finishTikTok(code, attempt.state);
      const text = await response.text();
      const paragraph = text.slice(text.indexOf("<h1>"), text.indexOf("</div>"));
      assert.equal(response.status, 200, `${code} status ${response.status}: ${paragraph}`);
      assert.match(text, pattern, `${code}: ${paragraph}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-tt-access-bad-expiry",
      "synthetic-tt-access-zero",
      "synthetic-tt-access-huge",
      "synthetic-tt-access-bad-refresh",
      "synthetic-tt-access-no-user",
      CLIENT_SECRET
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    const cancelled = await startTikTok();
    const cancelledResponse = await fetch(`${base}/api/oauth/tiktok/callback?error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelled.state)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /TikTok connection stopped/);
    assert.match(cancelledText, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(cancelledText.includes("<img"), false);
    const cancelledDocument = await readDocument();
    assert.equal(walkRecords(cancelledDocument, "oauthStates", "tiktok").some(item => item.state === cancelled.state), false);
    assert.equal(walkRecords(cancelledDocument, "oauthConsumedStates", "tiktok").some(item => item.state === cancelled.state), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishTikTok("tt-ok", cancelled.state);
    const cancelledReplayText = await cancelledReplay.text();
    assert.equal(cancelledReplay.status, 400);
    assert.match(cancelledReplayText, /OAuth state was already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const missingCode = await startTikTok();
    const missingCodeResponse = await fetch(`${base}/api/oauth/tiktok/callback?state=${encodeURIComponent(missingCode.state)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No TikTok code received/);
    const missingCodeDocument = await readDocument();
    assert.equal(walkRecords(missingCodeDocument, "oauthConsumedStates", "tiktok").some(item => item.state === missingCode.state), true);
    const missingCodeReplay = await finishTikTok("tt-ok", missingCode.state);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);

    const soonStart = await startTikTok();
    const soonCallback = await finishTikTok("tt-soon", soonStart.state);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /TikTok connected/);
    const soonAccount = await storedTikTokAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(hoursUntil(soonAccount.tokenExpiresAt) > 1.5 && hoursUntil(soonAccount.tokenExpiresAt) < 2.5, soonAccount.tokenExpiresAt);

    const refreshed = await fetch(`${base}/api/oauth/tiktok/status`, { headers: authHeaders });
    assert.equal(refreshed.status, 200, await refreshed.text());
    const refreshCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].codeVerifier, "");
    const refreshedAccount = await storedTikTokAccount();
    assert.equal(decryptCredential(refreshedAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(refreshedAccount.refreshCredential), SOON_REFRESH);
    assert.equal(refreshedAccount.status, "connected");
    assert.equal(refreshedAccount.needsReconnect, undefined);

    await writeFile(mockMode, "fail\n");
    const stableAccess = decryptCredential(refreshedAccount.credential);
    const stableRefresh = decryptCredential(refreshedAccount.refreshCredential);
    const failed = await fetch(`${base}/api/oauth/tiktok/status`, { headers: authHeaders });
    assert.equal(failed.status, 200, await failed.text());
    assert.equal(child.exitCode, null, output.text);
    const failedAccount = await storedTikTokAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), stableRefresh);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || "", /TikTok refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");

    await writeFile(mockMode, "malformed\n");
    const malformed = await fetch(`${base}/api/tiktok/account`, { headers: authHeaders });
    assert.equal(malformed.status, 200, await malformed.text());
    assert.equal(child.exitCode, null, output.text);
    const malformedAccount = await storedTikTokAccount();
    assert.equal(decryptCredential(malformedAccount.credential), stableAccess);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), stableRefresh);
    assert.equal(malformedAccount.needsReconnect, true);

    await writeFile(mockMode, "html\n");
    const htmlRefresh = await fetch(`${base}/api/oauth/tiktok/status`, { headers: authHeaders });
    assert.equal(htmlRefresh.status, 200, await htmlRefresh.text());
    assert.equal(child.exitCode, null, output.text);
    const htmlAccount = await storedTikTokAccount();
    assert.equal(decryptCredential(htmlAccount.credential), stableAccess);
    assert.equal(decryptCredential(htmlAccount.refreshCredential), stableRefresh);

    const diagnostic = await fetch(`${base}/api/oauth/tiktok/diagnostic`, { headers: authHeaders });
    const diagnosticText = await diagnostic.text();
    assert.equal(diagnostic.status, 200, diagnosticText);
    assert.match(diagnosticText, new RegExp(TIKTOK_PUBLIC_CALLBACK.replace(/[.]/g, "\\.")));
    assert.equal(diagnosticText.includes(CLIENT_SECRET), false);
    assert.equal(diagnosticText.includes(CLIENT_KEY), false);
    assert.equal(diagnosticText.includes("attacker.example"), false);
    assert.equal(diagnosticText.includes("probe=1"), false);
    assert.match(diagnosticText, /PKCE/);
    const debugStart = await fetch(`${base}/api/oauth/tiktok/debug-start`, { headers: authHeaders });
    const debugBody = await debugStart.json();
    assert.equal(debugStart.status, 200);
    assert.equal(debugBody.stateIssued, false);
    assert.equal(debugBody.pkce, "not-used");
    assert.equal(debugBody.redirectUri, TIKTOK_PUBLIC_CALLBACK);
    assert.equal(JSON.stringify(debugBody).includes(CLIENT_SECRET), false);
    assert.equal(JSON.stringify(debugBody).includes(CLIENT_KEY), false);
    assert.equal(debugBody.authUrl, undefined);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
