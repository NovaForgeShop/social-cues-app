// Instagram Login OAuth checks. Runs the real Social Cues server with a fake Instagram API.
// Does not call Instagram, Meta, or any other outside service.
// Run from the repository root: node --test instagram-oauth.contract.test.mjs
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
const CANONICAL_INSTAGRAM_CALLBACK = "https://socialcuesapp.com/api/oauth/instagram/callback";
const INSTAGRAM_PUBLIC_CALLBACK = "https://ig-dashboard.example.test/api/oauth/instagram/callback";
const ENCRYPTION_KEY = "instagram-oauth-test-encryption-key";
const SESSION_SECRET = "instagram-oauth-test-session-secret";
const LONG_TOKEN = "synthetic-ig-long-ok";
const SOON_TOKEN = "synthetic-ig-long-soon";
const REFRESHED_TOKEN = "synthetic-ig-long-refreshed";
const PROFILE_ID = "17841400000000001";
const BUSINESS_SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish",
  "instagram_business_manage_comments",
  "instagram_business_manage_messages",
  "instagram_business_manage_insights"
];
const LONG_SECONDS = 60 * 24 * 60 * 60;
const SOON_SECONDS = 5 * 24 * 60 * 60;

function block(source, start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.ok(startAt >= 0 && endAt > startAt, `source block not found: ${start}`);
  return source.slice(startAt, endAt);
}

function daysUntil(iso) {
  return (Date.parse(iso) - Date.now()) / (24 * 60 * 60 * 1000);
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

function instagramAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "instagram" && value.oauthProvider === "instagram") found.push(value);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "INSTAGRAM_OAUTH_MOCK_LOG", "INSTAGRAM_OAUTH_MOCK_MODE"].includes(name)) {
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

test("Instagram Login redirect URI is canonical and the callback refuses signed recovery", () => {
  const redirect = block(serverSource, "function instagramRedirectUri()", "function metaDataDeletionUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(instagramPublicAppUrl\)/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  assert.match(serverSource, /const instagramPublicAppUrl = \(process\.env\.INSTAGRAM_PUBLIC_APP_URL \|\| publicAppUrl\)/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/instagram/callback"', 'url.pathname === "/api/oauth/meta/callback"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /if \(error \|\| !code\)/);
  assert.match(callback, /await saveModel\(sharedModel\)/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/instagram/start"', 'url.pathname === "/api/oauth/instagram/callback"');
  assert.match(start, /opaque: true/);
  assert.match(start, /INSTAGRAM_APP_ID/);
  assert.match(start, /INSTAGRAM_APP_SECRET/);
  const refresh = block(serverSource, "async function refreshInstagramAccount(", "async function maybeRefreshInstagramAccountToken(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.ok(refresh.indexOf("instagramLongLivedExpiresAt") < refresh.indexOf("account.credential = stored"));
  assert.match(refresh, /account\.credential = previous\.credential/);
  const exchange = block(serverSource, "async function exchangeInstagramCode(", "async function exchangeXCode(");
  assert.match(exchange, /grant_type: "ig_exchange_token"/);
  assert.match(exchange, /Instagram long-lived token exchange returned no access token/);
  assert.match(exchange, /Instagram long-lived token exchange returned an unusable expiry/);
  assert.match(exchange, /accessToken: longToken\.access_token/);
  assert.doesNotMatch(exchange, /shortLivedAccessToken|exchangeWarning/);
  assert.match(serverSource, /process\.env\.META_API_VERSION \|\| "v26.0"/);
  assert.match(serverSource, /process\.env\.INSTAGRAM_API_VERSION \|\| metaApiVersion/);
  const insights = block(serverSource, 'url.pathname === "/api/meta/insights/instagram"', 'url.pathname === "/api/meta/instagram/media"');
  assert.match(insights, /fetchInstagramAccountInsights/);
  assert.match(serverSource, /metric_type: "total_value"/);
  assert.match(serverSource, /function normalizeInstagramMediaItem/);
  assert.match(serverSource, /previewUrl: mediaUrl \|\| thumbnailUrl \|\| permalink \|\| null/);
  const signedRequest = block(serverSource, "function metaSignedRequestSecrets(", "function metaSignedRequestUserId(");
  assert.match(signedRequest, /instagramAppSecret/);
  assert.match(signedRequest, /metaAppSecret/);
  assert.match(serverSource, /function persistMetaSignedRequestDisconnect/);
  assert.match(serverSource, /parseMetaSignedRequestDetails/);
});

test("Instagram Login fails closed until its own app credentials are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "instagram-oauth-missing-"));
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
      META_APP_ID: "meta-app-must-not-be-used",
      META_APP_SECRET: "meta-secret-must-not-be-used",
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
    const start = await fetch(`${base}/api/oauth/instagram/start`, { redirect: "manual", headers: hostileHeaders });
    const startText = await start.text();
    assert.equal(start.status, 200, startText);
    assert.match(startText, /Instagram Platform app credentials needed/);
    assert.match(startText, /INSTAGRAM_APP_ID/);
    assert.match(startText, /INSTAGRAM_APP_SECRET/);
    assert.match(startText, /Invalid platform app/);
    assert.match(startText, new RegExp(CANONICAL_INSTAGRAM_CALLBACK.replace(/[.]/g, "\\.")));
    assert.equal(startText.includes("attacker.example"), false);
    assert.match(startText, /Do not rely on <code>META_APP_ID<\/code>/);
    assert.equal(child.exitCode, null);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Instagram Login callback, long-lived exchange, refresh, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "instagram-oauth-"));
  const mockLog = path.join(dataDir, "instagram-mock.ndjson");
  const mockMode = path.join(dataDir, "instagram-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "ok\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.INSTAGRAM_OAUTH_MOCK_LOG || "";
const modePath = process.env.INSTAGRAM_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const scopes = ${JSON.stringify(BUSINESS_SCOPES.join(","))};
const profileId = "${PROFILE_ID}";

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function longLived(accessToken, expiresIn) {
  return jsonResponse({ access_token: accessToken, token_type: "bearer", expires_in: expiresIn });
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "api.instagram.com" && target.hostname !== "graph.instagram.com" && target.hostname !== "www.instagram.com") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const body = method === "POST" ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    const pathName = target.pathname;
    const grantType = body.get("grant_type") || target.searchParams.get("grant_type") || "";
    const accessToken = body.get("access_token") || target.searchParams.get("access_token") || "";
    await record({
      path: pathName,
      method,
      grantType,
      redirectUri: body.get("redirect_uri") || target.searchParams.get("redirect_uri") || "",
      code: body.get("code") || "",
      accessToken,
      metric: target.searchParams.get("metric") || "",
      metricType: target.searchParams.get("metric_type") || "",
      period: target.searchParams.get("period") || "",
      fields: target.searchParams.get("fields") || ""
    });
    if (target.hostname === "api.instagram.com" && pathName === "/oauth/access_token") {
      const code = body.get("code") || "";
      if (body.get("redirect_uri") !== "${CANONICAL_INSTAGRAM_CALLBACK}") {
        return jsonResponse({ error_message: "redirect mismatch" }, 400);
      }
      if (code === "ig-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "ig-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "ig-no-token") return jsonResponse({ user_id: profileId, permissions: scopes });
      if (code === "ig-html-error") return jsonResponse({ error_message: "<img src=x onerror=alert(1)>" }, 400);
      const shortToken = code === "ig-soon" ? "synthetic-ig-short-soon"
        : code === "ig-no-long" ? "synthetic-ig-short-no-long"
        : code === "ig-long-null" ? "synthetic-ig-short-long-null"
        : code === "ig-long-html" ? "synthetic-ig-short-long-html"
        : code === "ig-bad-expiry" ? "synthetic-ig-short-bad-expiry"
        : code === "ig-zero-expiry" ? "synthetic-ig-short-zero"
        : code === "ig-huge-expiry" ? "synthetic-ig-short-huge"
        : code === "ig-hour-expiry" ? "synthetic-ig-short-hour"
        : code === "ig-no-user" ? "synthetic-ig-short-no-user"
        : code === "ig-ok" ? "synthetic-ig-short-ok"
        : "";
      if (!shortToken) return jsonResponse({ error_message: "unknown synthetic code" }, 400);
      return jsonResponse({ access_token: shortToken, user_id: profileId, permissions: scopes });
    }
    if (target.hostname === "graph.instagram.com" && pathName === "/access_token") {
      const mode = (await readFile(modePath, "utf8").catch(() => "ok")).trim();
      if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (accessToken === "synthetic-ig-short-no-long") return jsonResponse({});
      if (accessToken === "synthetic-ig-short-long-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (accessToken === "synthetic-ig-short-long-html") return new Response("<html>no token</html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (accessToken === "synthetic-ig-short-bad-expiry") return longLived("synthetic-ig-long-bad-expiry", "nope");
      if (accessToken === "synthetic-ig-short-zero") return longLived("synthetic-ig-long-zero", 0);
      if (accessToken === "synthetic-ig-short-huge") return longLived("synthetic-ig-long-huge", ${LONG_SECONDS} * 1000);
      if (accessToken === "synthetic-ig-short-hour") return longLived("synthetic-ig-long-hour", 3600);
      if (accessToken === "synthetic-ig-short-no-user") return longLived("synthetic-ig-long-no-user", ${LONG_SECONDS});
      if (accessToken === "synthetic-ig-short-soon") return longLived("${SOON_TOKEN}", ${SOON_SECONDS});
      if (accessToken === "synthetic-ig-short-ok") return longLived("${LONG_TOKEN}", "${LONG_SECONDS}");
      return jsonResponse({ error_message: "unexpected synthetic short token" }, 400);
    }
    if (target.hostname === "graph.instagram.com" && pathName === "/refresh_access_token") {
      const mode = (await readFile(modePath, "utf8").catch(() => "ok")).trim();
      if (mode === "fail") return jsonResponse({ error_message: "Instagram refresh rejected by synthetic provider" }, 400);
      if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (grantType !== "ig_refresh_token") return jsonResponse({ error_message: "missing refresh grant" }, 400);
      if (accessToken !== "${SOON_TOKEN}" && accessToken !== "${REFRESHED_TOKEN}") {
        return jsonResponse({ error_message: "unexpected synthetic refresh token" }, 400);
      }
      return longLived("${REFRESHED_TOKEN}", ${SOON_SECONDS});
    }
    if (target.hostname === "graph.instagram.com" && pathName.endsWith("/me")) {
      if (accessToken === "synthetic-ig-long-no-user") return jsonResponse({});
      if (!accessToken) return jsonResponse({ error: { message: "missing token" } }, 401);
      return jsonResponse({
        id: profileId,
        user_id: profileId,
        username: "socialcues",
        account_type: "BUSINESS",
        media_count: 3
      });
    }
    if (target.hostname === "graph.instagram.com" && pathName.endsWith("/insights")) {
      const metric = target.searchParams.get("metric") || "";
      const metricType = target.searchParams.get("metric_type") || "";
      if (metric.includes("profile_views") && metricType !== "total_value") {
        return jsonResponse({ error: { message: "profile_views requires metric_type=total_value" } }, 400);
      }
      if (metric.includes("reach") && metric.includes("profile_views")) {
        return jsonResponse({ error: { message: "reach and profile_views cannot share one Insights query" } }, 400);
      }
      return jsonResponse({
        data: metric.split(",").filter(Boolean).map(name => ({
          name,
          period: target.searchParams.get("period") || "day",
          values: metricType === "total_value" ? undefined : [{ value: 12 }],
          total_value: metricType === "total_value" ? { value: 7 } : undefined
        }))
      });
    }
    if (target.hostname === "graph.instagram.com" && pathName.endsWith("/media") && method === "GET") {
      return jsonResponse({
        data: [{
          id: "ig-media-copyrighted-audio",
          media_type: "VIDEO",
          permalink: "https://www.instagram.com/reel/socialcues/",
          thumbnail_url: "https://scontent.example.test/thumb.jpg"
        }]
      });
    }
    return jsonResponse({ error_message: "unexpected Instagram path" }, 404);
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
      META_APP_ID: "meta-app-must-not-be-used",
      META_APP_SECRET: "meta-secret-must-not-be-used",
      INSTAGRAM_APP_ID: "ig-oauth-test-app-id",
      INSTAGRAM_APP_SECRET: "ig-oauth-test-app-secret",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      INSTAGRAM_OAUTH_MOCK_LOG: mockLog,
      INSTAGRAM_OAUTH_MOCK_MODE: mockMode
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

  async function storedInstagramAccount() {
    const accounts = instagramAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Instagram Login account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const status = await fetch(`${base}/api/oauth/meta/status`, { headers: hostileHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.instagramLogin?.redirectUri, CANONICAL_INSTAGRAM_CALLBACK);
    assert.equal(statusBody.instagramLogin?.configured, true);
    assert.equal(JSON.stringify(statusBody.instagramLogin).includes("attacker.example"), false);
    assert.equal(JSON.stringify(statusBody.instagramLogin).includes("127.0.0.1:9"), false);
    assert.equal(JSON.stringify(statusBody.instagramLogin).includes("meta-app-must-not-be-used"), false);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/instagram/callback?code=ig-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /<h1>Instagram OAuth state rejected<\/h1><p>OAuth state was not issued by this backend or was already used\.<\/p>/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Instagram Owner",
        email: `barton.cory.m+ig-oauth-${Date.now()}@gmail.com`,
        password: "ig-oauth-password-2026",
        workspaceName: "Instagram OAuth Workspace"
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
        name: "Instagram Other",
        email: `barton.cory.m+ig-oauth-other-${Date.now()}@gmail.com`,
        password: "ig-oauth-password-2026",
        workspaceName: "Instagram Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startInstagram() {
      const start = await fetch(`${base}/api/oauth/instagram/start`, { redirect: "manual", headers: authHeaders });
      assert.equal(start.status, 302, await start.text());
      const location = new URL(start.headers.get("location"));
      assert.equal(location.hostname, "www.instagram.com");
      assert.equal(location.pathname, "/oauth/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_INSTAGRAM_CALLBACK);
      assert.equal(location.searchParams.get("enable_fb_login"), "0");
      assert.equal(location.searchParams.get("force_authentication"), "1");
      assert.equal(location.searchParams.get("client_id"), "ig-oauth-test-app-id");
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      const document = await readDocument();
      const record = (document.shared?.oauthStates || []).find(item => item.state === state && item.provider === "instagram");
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.redirectUri, CANONICAL_INSTAGRAM_CALLBACK);
      return { state, location, record };
    }

    async function finishInstagram(code, state, headers = authHeaders, extra = "") {
      return fetch(`${base}/api/oauth/instagram/callback?${extra}code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
        headers
      });
    }

    const started = await startInstagram();
    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishInstagram("ig-ok", started.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /Instagram connected/);
    assert.equal(okText.includes(LONG_TOKEN), false);
    assert.equal(okText.includes("synthetic-ig-short-ok"), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /oauth/access_token",
      "GET /access_token",
      "GET /v26.0/me"
    ]);
    assert.equal(okCalls[0].redirectUri, CANONICAL_INSTAGRAM_CALLBACK);
    assert.equal(okCalls[0].code, "ig-ok");
    assert.equal(okCalls[1].grantType, "ig_exchange_token");
    assert.equal(okCalls[1].accessToken, "synthetic-ig-short-ok");
    assert.equal(okCalls[2].accessToken, LONG_TOKEN);
    const stored = await storedInstagramAccount();
    assert.equal(stored.providerAccountId, PROFILE_ID);
    assert.equal(stored.handle, "@socialcues");
    assert.equal(stored.status, "connected");
    assert.equal(stored.oauthProvider, "instagram");
    assert.equal(stored.credential?.alg, "aes-256-gcm");
    assert.equal(decryptCredential(stored.credential), LONG_TOKEN);
    assert.ok(daysUntil(stored.tokenExpiresAt) > 59 && daysUntil(stored.tokenExpiresAt) < 61, stored.tokenExpiresAt);
    assert.deepEqual(stored.scopes, BUSINESS_SCOPES);
    assert.equal(JSON.stringify(await readDocument()).includes(LONG_TOKEN), false);
    assert.equal(JSON.stringify(await readDocument()).includes("synthetic-ig-short-ok"), false);

    const quietAccounts = await fetch(`${base}/api/meta/instagram/accounts`, { headers: authHeaders });
    assert.equal(quietAccounts.status, 200);
    assert.equal((await readCalls()).some(call => call.path === "/refresh_access_token"), false);

    const insightsResponse = await fetch(`${base}/api/meta/insights/instagram`, { headers: authHeaders });
    const insightsBody = await insightsResponse.json();
    assert.equal(insightsResponse.status, 200, JSON.stringify(insightsBody));
    const insightCalls = (await readCalls()).filter(call => String(call.path || "").endsWith("/insights"));
    assert.equal(insightCalls.length, 2);
    assert.equal(insightCalls[0].metric, "reach");
    assert.equal(insightCalls[0].metricType, "");
    assert.equal(insightCalls[1].metric, "profile_views");
    assert.equal(insightCalls[1].metricType, "total_value");
    assert.equal(insightsBody.insights.some(item => item.name === "reach"), true);
    assert.equal(insightsBody.insights.some(item => item.name === "profile_views"), true);

    const mediaResponse = await fetch(`${base}/api/meta/instagram/media`, { headers: authHeaders });
    const mediaBody = await mediaResponse.json();
    assert.equal(mediaResponse.status, 200, JSON.stringify(mediaBody));
    assert.equal(mediaBody.media[0].media_url, null);
    assert.equal(mediaBody.media[0].previewUrl, "https://scontent.example.test/thumb.jpg");
    assert.equal(mediaBody.media[0].permalink, "https://www.instagram.com/reel/socialcues/");

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishInstagram("ig-ok", started.state);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /OAuth state was already used\. Start the connection again\./);
    assert.equal((await readCalls()).length, callCountAfterOk);
    assert.equal(decryptCredential((await storedInstagramAccount()).credential), LONG_TOKEN);

    const loggedOutStart = await startInstagram();
    const loggedOut = await finishInstagram("ig-ok", loggedOutStart.state, hostileHeaders);
    const loggedOutText = await loggedOut.text();
    assert.equal(loggedOut.status, 400);
    assert.match(loggedOutText, /Sign in to the same Social Cues account/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const wrongOwnerStart = await startInstagram();
    const wrongOwner = await finishInstagram("ig-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /different signed-in Social Cues user/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const missingOwnerStart = await startInstagram();
    const missingDocument = await readDocument();
    const missingRecord = (missingDocument.shared?.oauthStates || []).find(item => item.state === missingOwnerStart.state && item.provider === "instagram");
    assert.ok(missingRecord?.ownerUserId);
    delete missingRecord.ownerUserId;
    delete missingRecord.userId;
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(missingDocument));
    const missingOwner = await finishInstagram("ig-ok", missingOwnerStart.state);
    const missingOwnerText = await missingOwner.text();
    assert.equal(missingOwner.status, 400);
    assert.match(missingOwnerText, /Sign in to the same Social Cues account/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const signedMisuse = signedOAuthState({
      provider: "instagram",
      platform: "instagram",
      nonce: "forged-nonce",
      ownerUserId: ownerId,
      userId: ownerId,
      redirectUri: "https://attacker.example/api/oauth/instagram/callback",
      requestedScopes: BUSINESS_SCOPES,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    });
    const signedCallback = await finishInstagram("ig-ok", signedMisuse);
    const signedText = await signedCallback.text();
    assert.equal(signedCallback.status, 400);
    assert.match(signedText, /OAuth state was not issued by this backend or was already used/);
    assert.equal(JSON.stringify(await readCalls()).includes("attacker.example"), false);

    for (const [code, pattern] of [
      ["ig-null", /unusable response/],
      ["ig-html", /unusable response/],
      ["ig-no-token", /returned no access token/],
      ["ig-html-error", /&lt;img src=x onerror=alert\(1\)&gt;/],
      ["ig-no-long", /returned no access token/],
      ["ig-long-null", /unusable response/],
      ["ig-long-html", /unusable response/],
      ["ig-bad-expiry", /unusable expiry/],
      ["ig-zero-expiry", /unusable expiry/],
      ["ig-huge-expiry", /unusable expiry/],
      ["ig-hour-expiry", /unusable expiry/],
      ["ig-no-user", /no provider account id/]
    ]) {
      const attempt = await startInstagram();
      const response = await finishInstagram(code, attempt.state);
      const text = await response.text();
      const paragraph = text.slice(text.indexOf("<h1>"), text.indexOf("</div>"));
      assert.equal(response.status, 200, `${code} status ${response.status}: ${paragraph}`);
      assert.match(text, pattern, `${code}: ${paragraph}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-ig-long-bad-expiry",
      "synthetic-ig-long-zero",
      "synthetic-ig-long-huge",
      "synthetic-ig-long-hour",
      "synthetic-ig-long-no-user",
      "synthetic-ig-short-ok"
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }
    assert.equal(decryptCredential((await storedInstagramAccount()).credential), LONG_TOKEN);

    const cancelled = await startInstagram();
    const cancelledResponse = await fetch(`${base}/api/oauth/instagram/callback?error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelled.state)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /Instagram connection stopped/);
    assert.match(cancelledText, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(cancelledText.includes("<img"), false);
    const cancelledDocument = await readDocument();
    assert.equal((cancelledDocument.shared?.oauthStates || []).some(item => item.state === cancelled.state), false);
    assert.equal((cancelledDocument.shared?.oauthConsumedStates || []).some(item => item.state === cancelled.state && item.provider === "instagram"), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishInstagram("ig-ok", cancelled.state);
    const cancelledReplayText = await cancelledReplay.text();
    assert.equal(cancelledReplay.status, 400);
    assert.match(cancelledReplayText, /OAuth state was already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);
    assert.equal(decryptCredential((await storedInstagramAccount()).credential), LONG_TOKEN);

    const missingCode = await startInstagram();
    const missingCodeResponse = await fetch(`${base}/api/oauth/instagram/callback?state=${encodeURIComponent(missingCode.state)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No Instagram code received/);
    const missingCodeReplay = await finishInstagram("ig-ok", missingCode.state);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);
    assert.equal((await readCalls()).filter(call => call.code === "ig-ok").length, 1);

    const soonStart = await startInstagram();
    const soonCallback = await finishInstagram("ig-soon", soonStart.state);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Instagram connected/);
    const soonAccount = await storedInstagramAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.ok(daysUntil(soonAccount.tokenExpiresAt) > 4.8 && daysUntil(soonAccount.tokenExpiresAt) < 5.2, soonAccount.tokenExpiresAt);

    const refreshed = await fetch(`${base}/api/meta/instagram/accounts`, { headers: authHeaders });
    assert.equal(refreshed.status, 200, await refreshed.text());
    const refreshCalls = (await readCalls()).filter(call => call.path === "/refresh_access_token");
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].grantType, "ig_refresh_token");
    assert.equal(refreshCalls[0].accessToken, SOON_TOKEN);
    const refreshedAccount = await storedInstagramAccount();
    assert.equal(decryptCredential(refreshedAccount.credential), REFRESHED_TOKEN);
    assert.equal(refreshedAccount.status, "connected");
    assert.equal(refreshedAccount.needsReconnect, undefined);
    assert.equal(refreshedAccount.oauthProvider, "instagram");

    await writeFile(mockMode, "fail\n");
    const stableBeforeFailure = decryptCredential(refreshedAccount.credential);
    const failed = await fetch(`${base}/api/meta/instagram/accounts`, { headers: authHeaders });
    assert.equal(failed.status, 200, await failed.text());
    assert.equal(child.exitCode, null, output.text);
    const failedAccount = await storedInstagramAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableBeforeFailure);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || "", /Instagram refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");
    assert.equal(failedAccount.oauthProvider, "instagram");

    await writeFile(mockMode, "malformed\n");
    const malformed = await fetch(`${base}/api/meta/instagram/accounts`, { headers: authHeaders });
    assert.equal(malformed.status, 200, await malformed.text());
    assert.equal(child.exitCode, null, output.text);
    const malformedAccount = await storedInstagramAccount();
    assert.equal(decryptCredential(malformedAccount.credential), stableBeforeFailure);
    assert.equal(malformedAccount.needsReconnect, true);
    assert.match(malformedAccount.lastTokenError || "", /unusable response/);
    const health = await fetch(`${base}/health`);
    assert.equal(health.ok, true);
    assert.equal((await readCalls()).some(call => call.blocked), false);

    const deletionPayload = Buffer.from(JSON.stringify({
      algorithm: "HMAC-SHA256",
      user_id: PROFILE_ID,
      issued_at: Math.floor(Date.now() / 1000)
    })).toString("base64url");
    const metaSignature = crypto.createHmac("sha256", "meta-secret-must-not-be-used").update(deletionPayload).digest("base64url");
    const facebookStyleDeauthorize = await fetch(`${base}/api/meta/deauthorize`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ signed_request: `${metaSignature}.${deletionPayload}` })
    });
    assert.equal(facebookStyleDeauthorize.status, 200, await facebookStyleDeauthorize.text());

    const instagramSignature = crypto.createHmac("sha256", "ig-oauth-test-app-secret").update(deletionPayload).digest("base64url");
    const instagramDeletion = await fetch(`${base}/api/meta/data-deletion`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ signed_request: `${instagramSignature}.${deletionPayload}` })
    });
    const instagramDeletionBody = await instagramDeletion.json();
    assert.equal(instagramDeletion.status, 200, JSON.stringify(instagramDeletionBody));
    assert.ok(instagramDeletionBody.confirmation_code);
    const deletedAccounts = [];
    const walkDeleted = value => {
      if (!value || typeof value !== "object") return;
      if (value.platform === "instagram" && (value.status === "deleted by user request" || String(value.providerAccountId || value.instagramUserId || "") === PROFILE_ID)) {
        deletedAccounts.push(value);
      }
      for (const child of Object.values(value)) walkDeleted(child);
    };
    walkDeleted(await readDocument());
    assert.ok(deletedAccounts.length >= 1, "Instagram account missing after signed data deletion");
    assert.equal(deletedAccounts[0].status, "deleted by user request");
    assert.equal(deletedAccounts[0].credential, undefined);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("an Instagram-specific public URL wins over PUBLIC_APP_URL and the request host", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "instagram-oauth-url-"));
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
      INSTAGRAM_PUBLIC_APP_URL: "https://ig-dashboard.example.test",
      PUBLIC_APP_URL: "https://public.example.test",
      META_PUBLIC_APP_URL: "https://meta.example.test",
      INSTAGRAM_APP_ID: "ig-oauth-test-app-id",
      INSTAGRAM_APP_SECRET: "ig-oauth-test-app-secret",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const status = await fetch(`${base}/api/oauth/meta/status`, {
      headers: { "x-forwarded-host": "attacker.example", "x-forwarded-proto": "https", host: "attacker.example" }
    });
    const body = await status.json();
    assert.equal(status.status, 200);
    assert.equal(body.instagramLogin?.redirectUri, INSTAGRAM_PUBLIC_CALLBACK);
    assert.equal(JSON.stringify(body.instagramLogin).includes("public.example.test"), false);
    assert.equal(JSON.stringify(body.instagramLogin).includes("meta.example.test"), false);
    assert.equal(JSON.stringify(body.instagramLogin).includes("attacker.example"), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
