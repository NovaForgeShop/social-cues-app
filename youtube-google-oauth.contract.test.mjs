// YouTube and Google Business Profile OAuth checks.
// Runs the real Social Cues server with a fake Google API.
// Does not call Google or any other outside service.
// Run from the repository root: node --test youtube-google-oauth.contract.test.mjs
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
const CANONICAL_CALLBACK = "https://yt-dashboard.example.test/api/oauth/youtube/callback";
const ENCRYPTION_KEY = "youtube-google-oauth-test-encryption-key";
const SESSION_SECRET = "youtube-google-oauth-test-session-secret";
const CLIENT_ID = "yt-oauth-test-client.apps.googleusercontent.com";
const CLIENT_SECRET = "yt-oauth-test-client-secret";
const ACCESS_TOKEN = "synthetic-yt-access-ok";
const REFRESH_TOKEN = "synthetic-yt-refresh-ok";
const OMIT_ACCESS = "synthetic-yt-access-omit-refresh";
const SOON_TOKEN = "synthetic-yt-access-soon";
const SOON_REFRESH = "synthetic-yt-refresh-soon";
const REFRESHED_TOKEN = "synthetic-yt-access-refreshed";
const FAIL_TOKEN = "synthetic-yt-access-fail";
const FAIL_REFRESH = "synthetic-yt-refresh-fail";
const BUSINESS_TOKEN = "synthetic-gb-access-ok";
const BUSINESS_REFRESH = "synthetic-gb-refresh-ok";
const BUSINESS_SOON_TOKEN = "synthetic-gb-access-soon";
const BUSINESS_SOON_REFRESH = "synthetic-gb-refresh-soon";
const CHANNEL_ID = "UCcontractyoutube01";
const LOCATION_ID = "locations/contract-location-1";
const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/yt-analytics.readonly"
].join(" ");
const BUSINESS_SCOPE = "https://www.googleapis.com/auth/business.manage";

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
    if (/^(?:META|FACEBOOK|INSTAGRAM|THREADS|X_|TWITTER|TIKTOK|PINTEREST|CANVA|SHOPIFY|ETSY|LINKEDIN|PATREON|TWITCH|GOOGLE|YOUTUBE|DISCORD|MANYCHAT|ELEVENLABS|REDDIT|OPENAI|STRIPE|SUPABASE|SENTRY|VERCEL|VAPID|RESEND)_/i.test(name)
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "GOOGLE_OAUTH_MOCK_LOG", "GOOGLE_OAUTH_MOCK_MODE"].includes(name)) {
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

test("YouTube and Google Business redirect URI is canonical and both flows use server-side PKCE", () => {
  const redirect = block(serverSource, "function youtubeRedirectUri()", "function shopifyRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(googlePublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/youtube\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  const authorize = block(serverSource, "function googleOAuthUrl(", "function youtubeOAuthUrl(");
  assert.match(authorize, /code_challenge: challenge/);
  assert.match(authorize, /code_challenge_method: "S256"/);
  assert.doesNotMatch(authorize, /code_verifier/);
  const issue = block(serverSource, "function issueGoogleOAuth(", "function googleOAuthSetupPage(");
  assert.match(issue, /opaque: true/);
  assert.match(issue, /codeVerifier: verifier/);
  assert.match(issue, /codeChallenge\(verifier\)/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/youtube/start"', 'url.pathname === "/api/oauth/youtube/callback"');
  assert.match(start, /if \(!session\?\.user\) return html\(res, 401/);
  assert.match(start, /googleClientId \|\| !googleClientSecret/);
  assert.match(start, /googleOAuthSetupPage/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/youtube/callback"', 'url.pathname === "/api/oauth/meta/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /oauthCancelledBody\("YouTube", "youtube"\)/);
  assert.match(callback, /oauthStateRejectedBody\("YouTube", "youtube"\)/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"YouTube\", \"youtube\")"));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("No YouTube code received"));
  const exchange = block(serverSource, "async function exchangeGoogleOAuthCode(", "async function listGoogleBusinessAccounts(");
  assert.match(exchange, /code_verifier: verifier/);
  assert.match(exchange, /readGoogleJson/);
  assert.match(exchange, /Google token exchange returned no access token/);
  assert.match(exchange, /Google token exchange returned an unusable expiry/);
  assert.match(exchange, /googleAccessTokenExpiresAt/);
  const refresh = block(serverSource, "async function refreshYouTubeAccount(", "async function usableXAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /restoreGoogleAccountSnapshot/);
  assert.ok(refresh.indexOf("googleAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  const business = block(serverSource, "async function exchangeGoogleBusinessCode(", "async function exchangeGoogleCode(");
  assert.match(business, /exchangeGoogleOAuthCode\(code, verifier/);
  const youtube = block(serverSource, "async function exchangeGoogleCode(", "async function exchangeLinkedInCode(");
  assert.match(youtube, /exchangeGoogleOAuthCode\(code, verifier/);
});

test("Google OAuth fails closed until the client id and secret are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "youtube-google-oauth-missing-"));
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
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      PUBLIC_APP_URL: "http://127.0.0.1:9",
      GOOGLE_PUBLIC_APP_URL: "https://yt-dashboard.example.test",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const hostileHeaders = { host: "attacker.example", "x-forwarded-host": "attacker.example", "x-forwarded-proto": "http" };
  try {
    await waitForServer(base, child, () => output);
    for (const pathName of ["/api/oauth/youtube/start", "/api/oauth/youtube/start?service=business", "/api/oauth/connect-url?provider=youtube"]) {
      const response = await fetch(`${base}${pathName}`, { redirect: "manual", headers: hostileHeaders });
      const text = await response.text();
      assert.equal(response.status, 401, `${pathName} ${text}`);
      assert.equal(response.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
    }
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Google Setup Owner",
        email: `barton.cory.m+yt-missing-${Date.now()}@gmail.com`,
        password: "yt-oauth-password-2026",
        workspaceName: "Google Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/youtube/start?service=business`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 200, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /Google OAuth client needed/);
    assert.match(setupText, /GOOGLE_CLIENT_ID/);
    assert.match(setupText, /GOOGLE_CLIENT_SECRET/);
    assert.match(setupText, /https:\/\/yt-dashboard\.example\.test\/api\/oauth\/youtube\/callback/);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("<img"), false);
    assert.equal(output.includes("accounts.google.com"), false);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=youtube&service=business`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409);
    assert.equal(connectBody.ok, false);
    assert.equal(connectBody.url, undefined);
    assert.equal(JSON.stringify(connectBody).includes("accounts.google.com"), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("YouTube and Google Business callback, PKCE, refresh, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "youtube-google-oauth-"));
  const mockLog = path.join(dataDir, "google-mock.ndjson");
  const mockMode = path.join(dataDir, "google-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "ok\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.GOOGLE_OAUTH_MOCK_LOG || "";
const modePath = process.env.GOOGLE_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const allowed = new Set([
  "oauth2.googleapis.com",
  "www.googleapis.com",
  "mybusinessaccountmanagement.googleapis.com",
  "mybusinessbusinessinformation.googleapis.com"
]);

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
    if (!allowed.has(target.hostname)) {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const body = method === "POST" ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    await record({
      path: target.pathname,
      method,
      grantType: body.get("grant_type") || "",
      redirectUri: body.get("redirect_uri") || "",
      code: body.get("code") || "",
      codeVerifier: body.get("code_verifier") || "",
      refreshToken: body.get("refresh_token") || "",
      hasClientSecret: Boolean(body.get("client_secret"))
    });
    if (target.hostname === "oauth2.googleapis.com" && target.pathname === "/token") {
      const mode = (await readFile(modePath, "utf8").catch(() => "ok")).trim();
      if (body.get("grant_type") === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "invalid_grant", error_description: "Google refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("<html>refresh broke</html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (mode === "empty") return new Response("", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "bad-expiry") return jsonResponse({ access_token: "synthetic-yt-access-bad-refresh", expires_in: "nope" });
        if (mode === "keep-refresh") {
          return jsonResponse({ token_type: "Bearer", expires_in: 600, access_token: "${REFRESHED_TOKEN}", scope: "${YOUTUBE_SCOPES}" });
        }
        return jsonResponse({
          token_type: "Bearer",
          expires_in: "600",
          access_token: "${REFRESHED_TOKEN}",
          refresh_token: "synthetic-yt-refresh-rotated",
          scope: "${YOUTUBE_SCOPES}"
        });
      }
      const code = body.get("code") || "";
      if (!body.get("code_verifier")) return jsonResponse({ error: "invalid_request", error_description: "missing verifier" }, 400);
      if (code === "yt-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "yt-empty") return new Response("   ", { status: 200, headers: { "Content-Type": "text/plain" } });
      if (code === "yt-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "yt-array") return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "yt-no-token") return jsonResponse({ token_type: "Bearer", expires_in: 3600 });
      if (code === "yt-bad-expiry") return jsonResponse({ access_token: "synthetic-yt-access-bad-expiry", refresh_token: "synthetic-yt-refresh-bad-expiry", expires_in: "nope" });
      if (code === "yt-zero-expiry") return jsonResponse({ access_token: "synthetic-yt-access-zero", refresh_token: "synthetic-yt-refresh-zero", expires_in: 0 });
      if (code === "yt-huge-expiry") return jsonResponse({ access_token: "synthetic-yt-access-huge", refresh_token: "synthetic-yt-refresh-huge", expires_in: 7200000 });
      if (code === "yt-html-error") return jsonResponse({ error: "invalid_request", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "yt-omit-refresh") {
        return jsonResponse({ token_type: "Bearer", expires_in: "3600", access_token: "${OMIT_ACCESS}", scope: "${YOUTUBE_SCOPES}" });
      }
      if (code === "yt-soon") {
        return jsonResponse({ token_type: "Bearer", expires_in: 30, access_token: "${SOON_TOKEN}", refresh_token: "${SOON_REFRESH}", scope: "${YOUTUBE_SCOPES}" });
      }
      if (code === "yt-fail") {
        return jsonResponse({ token_type: "Bearer", expires_in: 30, access_token: "${FAIL_TOKEN}", refresh_token: "${FAIL_REFRESH}", scope: "${YOUTUBE_SCOPES}" });
      }
      if (code === "yt-bad-channel") {
        return jsonResponse({ token_type: "Bearer", expires_in: 3600, access_token: "synthetic-yt-access-bad-channel", refresh_token: "synthetic-yt-refresh-bad-channel", scope: "${YOUTUBE_SCOPES}" });
      }
      if (code === "gb-ok" || code === "gb-html-locations" || code === "gb-soon") {
        const soon = code === "gb-soon";
        return jsonResponse({
          token_type: "Bearer",
          expires_in: soon ? 30 : 3600,
          access_token: soon ? "${BUSINESS_SOON_TOKEN}" : "${BUSINESS_TOKEN}",
          refresh_token: soon ? "${BUSINESS_SOON_REFRESH}" : "${BUSINESS_REFRESH}",
          scope: "${BUSINESS_SCOPE}"
        });
      }
      if (code === "yt-ok") {
        return jsonResponse({
          token_type: "Bearer",
          expires_in: "3600",
          access_token: "${ACCESS_TOKEN}",
          refresh_token: "${REFRESH_TOKEN}",
          scope: "${YOUTUBE_SCOPES}"
        });
      }
      return jsonResponse({ error: "invalid_request", error_description: "unknown synthetic code" }, 400);
    }
    if (target.hostname === "www.googleapis.com" && target.pathname === "/youtube/v3/channels") {
      const authorization = String(init.headers?.Authorization || init.headers?.authorization || "");
      if (authorization.includes("synthetic-yt-access-bad-channel")) {
        return new Response("<html>channel broke</html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      return jsonResponse({
        items: [{ id: "${CHANNEL_ID}", snippet: { title: "Contract YouTube Channel", customUrl: "@contract-youtube" } }]
      });
    }
    if (target.hostname === "mybusinessaccountmanagement.googleapis.com" && target.pathname === "/v1/accounts") {
      return jsonResponse({
        accounts: [{ name: "accounts/contract-business", accountName: "Contract Business", type: "LOCATION_GROUP", role: "PRIMARY_OWNER" }]
      });
    }
    if (target.hostname === "mybusinessbusinessinformation.googleapis.com") {
      const authorization = String(init.headers?.Authorization || init.headers?.authorization || "");
      if (authorization.includes("${BUSINESS_TOKEN}") && target.pathname.endsWith("/locations") && (await readFile(modePath, "utf8").catch(() => "")).includes("locations-html")) {
        return new Response("<html>locations broke</html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      return jsonResponse({
        locations: [{ name: "${LOCATION_ID}", title: "Contract Business Location", storeCode: "C-01" }]
      });
    }
    await record({ unexpected: target.href });
    throw new Error("Unexpected Google request");
  }
  return originalFetch(input, init);
};
`);
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      PUBLIC_APP_URL: "http://127.0.0.1:9",
      GOOGLE_PUBLIC_APP_URL: "https://yt-dashboard.example.test",
      GOOGLE_CLIENT_ID: CLIENT_ID,
      GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      GOOGLE_OAUTH_MOCK_LOG: mockLog,
      GOOGLE_OAUTH_MOCK_MODE: mockMode
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const hostileHeaders = { host: "attacker.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" };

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

  function accounts(document, platform) {
    return walkRecords(document, value => value.platform === platform && value.oauthProvider === "google");
  }

  try {
    await waitForServer(base, child, () => output);
    const loggedOutStart = await fetch(`${base}/api/oauth/youtube/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    const loggedOutBusiness = await fetch(`${base}/api/oauth/youtube/start?service=business`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutBusiness.status, 401);
    const loggedOutConnect = await fetch(`${base}/api/oauth/connect-url?provider=youtube`, { headers: hostileHeaders });
    assert.equal(loggedOutConnect.status, 401);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "YouTube Owner",
        email: `barton.cory.m+yt-oauth-${Date.now()}@gmail.com`,
        password: "yt-oauth-password-2026",
        workspaceName: "YouTube OAuth Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const token = signupBody.session?.token || "";
    const ownerId = signupBody.user?.id || signupBody.session?.user?.id || "";
    assert.ok(token);
    assert.ok(ownerId);
    const authHeaders = { ...hostileHeaders, Authorization: `Bearer ${token}` };

    const otherSignup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "YouTube Other",
        email: `barton.cory.m+yt-oauth-other-${Date.now()}@gmail.com`,
        password: "yt-oauth-password-2026",
        workspaceName: "YouTube Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startGoogle(service = "") {
      const pathName = service ? `/api/oauth/youtube/start?service=${service}` : "/api/oauth/youtube/start";
      const start = await fetch(`${base}${pathName}`, { redirect: "manual", headers: authHeaders });
      const startText = await start.text();
      assert.equal(start.status, 302, startText);
      const location = new URL(start.headers.get("location"));
      assert.equal(location.origin, "https://accounts.google.com");
      assert.equal(location.pathname, "/o/oauth2/v2/auth");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      assert.equal(location.searchParams.has("code_verifier"), false);
      assert.equal(location.href.includes(CLIENT_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("evil.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      const document = await readDocument();
      const record = (document.shared?.oauthStates || []).find(item => item.state === state && item.provider === "youtube");
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.platform, service === "business" ? "google_business" : "youtube");
      assert.equal(record?.redirectUri, CANONICAL_CALLBACK);
      assert.ok(record?.codeVerifier);
      assert.equal(state.includes(record.codeVerifier), false);
      assert.equal(location.searchParams.get("code_challenge"), crypto.createHash("sha256").update(record.codeVerifier).digest("base64url"));
      assert.equal(JSON.stringify(document.oauthEvents || document.shared?.oauthEvents || []).includes(record.codeVerifier), false);
      return { state, location, record };
    }

    async function finish(code, state, headers = authHeaders, query = "") {
      const suffix = query ? `&${query}` : "";
      return fetch(`${base}/api/oauth/youtube/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}${suffix}`, { headers });
    }

    const status = await fetch(`${base}/api/oauth/youtube/status`, { headers: hostileHeaders });
    const statusBody = await status.json();
    assert.equal(statusBody.redirectUri, CANONICAL_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes(CLIENT_SECRET), false);
    assert.equal(JSON.stringify(statusBody).includes("attacker.example"), false);

    const connect = await fetch(`${base}/api/oauth/connect-url?provider=youtube&platform=google_business`, { headers: authHeaders });
    const connectBody = await connect.json();
    assert.equal(connect.status, 200, JSON.stringify(connectBody));
    const connectUrl = new URL(connectBody.url);
    assert.equal(connectUrl.searchParams.get("redirect_uri"), CANONICAL_CALLBACK);
    assert.equal(connectUrl.searchParams.get("scope"), BUSINESS_SCOPE);
    assert.equal(connectUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(connectUrl.searchParams.has("code_verifier"), false);
    assert.equal(JSON.stringify(connectBody).includes(CLIENT_SECRET), false);
    const connectState = connectUrl.searchParams.get("state");
    const connectDocument = await readDocument();
    const connectRecord = (connectDocument.shared?.oauthStates || []).find(item => item.state === connectState);
    assert.equal(connectRecord?.platform, "google_business");
    assert.equal(JSON.stringify(connectBody).includes(connectRecord.codeVerifier), false);

    const callsBeforeBad = (await readCalls()).length;
    for (const code of ["yt-null", "yt-empty", "yt-html", "yt-array", "yt-no-token", "yt-bad-expiry", "yt-zero-expiry", "yt-huge-expiry", "yt-html-error", "yt-bad-channel"]) {
      const started = await startGoogle();
      const response = await finish(code, started.state);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} ${text}`);
      assert.match(text, /YouTube wasn(?:'|&#39;)t connected/);
      assert.equal(text.includes("<img"), false);
      if (code === "yt-html-error") assert.equal(text.includes("<img"), false);
    assert.equal(text.includes("onerror"), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
      assert.equal(text.includes(started.record.codeVerifier), false);
      const replay = await finish(code, started.state);
      assert.equal(replay.status, 400);
      assert.match(await replay.text(), /already used/);
    }
    const badCalls = (await readCalls()).slice(callsBeforeBad);
    assert.equal(badCalls.some(call => call.blocked), false);
    assert.equal(badCalls.filter(call => call.path === "/token").every(call => call.redirectUri === CANONICAL_CALLBACK && call.codeVerifier && call.hasClientSecret), true);
    assert.equal(badCalls.some(call => call.code === "yt-bad-expiry" && call.path !== "/token"), false);

    const cancelled = await startGoogle();
    const cancelledResponse = await fetch(`${base}/api/oauth/youtube/callback?error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelled.state)}`, { headers: authHeaders });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /YouTube wasn(?:'|&#39;)t connected/);
    assert.match(cancelledText, /oauth_status=cancelled/);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes("access_denied"), false);
    const cancelledDocument = await readDocument();
    assert.equal((cancelledDocument.shared?.oauthStates || []).some(item => item.state === cancelled.state), false);
    assert.equal((cancelledDocument.shared?.oauthConsumedStates || []).some(item => item.state === cancelled.state && item.provider === "youtube"), true);
    const cancelledReplay = await finish("yt-ok", cancelled.state);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);

    const missingCode = await startGoogle("business");
    const missingCodeResponse = await fetch(`${base}/api/oauth/youtube/callback?state=${encodeURIComponent(missingCode.state)}`, { headers: authHeaders });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No YouTube code received/);
    const missingReplay = await finish("gb-ok", missingCode.state);
    assert.equal(missingReplay.status, 400);
    assert.match(await missingReplay.text(), /already used/);

    const providerError = await startGoogle("business");
    const providerErrorResponse = await fetch(`${base}/api/oauth/youtube/callback?error=access_denied&error_description=${encodeURIComponent("user said <no>")}&state=${encodeURIComponent(providerError.state)}`, { headers: authHeaders });
    const providerErrorText = await providerErrorResponse.text();
    assert.match(providerErrorText, /YouTube wasn(?:'|&#39;)t connected/);
    assert.match(providerErrorText, /oauth_status=cancelled/);
    assert.equal(providerErrorText.includes("<no>"), false);
    assert.equal(providerErrorText.includes("access_denied"), false);
    const providerReplay = await finish("gb-ok", providerError.state);
    assert.equal(providerReplay.status, 400);
    assert.match(await providerReplay.text(), /already used/);
    assert.equal((await readCalls()).some(call => call.code === "gb-ok"), false);

    const wrongOwnerStart = await startGoogle();
    const wrongOwner = await finish("yt-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);
    const loggedOutStartState = await startGoogle();
    const loggedOut = await finish("yt-ok", loggedOutStartState.state, hostileHeaders);
    const loggedOutText = await loggedOut.text();
    assert.equal(loggedOut.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).some(call => call.code === "yt-ok"), false);

    const started = await startGoogle();
    const okCallback = await finish("yt-ok", started.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText);
    assert.match(okText, /Contract YouTube Channel connected and selected for YouTube/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(REFRESH_TOKEN), false);
    assert.equal(okText.includes(started.record.codeVerifier), false);
    const stored = accounts(await readDocument(), "youtube").find(account => account.providerAccountId === CHANNEL_ID);
    assert.equal(stored.status, "connected");
    assert.equal(stored.ownerUserId, ownerId);
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(hoursUntil(stored.tokenExpiresAt) > 0.9 && hoursUntil(stored.tokenExpiresAt) < 1.1, stored.tokenExpiresAt);
    const successReplay = await finish("yt-ok", started.state);
    assert.equal(successReplay.status, 400);
    assert.match(await successReplay.text(), /already used/);

    const reauth = await startGoogle();
    const reauthCallback = await finish("yt-omit-refresh", reauth.state);
    assert.equal(reauthCallback.status, 200, await reauthCallback.text());
    const reauthStored = accounts(await readDocument(), "youtube").find(account => account.providerAccountId === CHANNEL_ID);
    assert.equal(decryptCredential(reauthStored.credential), OMIT_ACCESS);
    assert.equal(decryptCredential(reauthStored.refreshCredential), REFRESH_TOKEN);

    const soon = await startGoogle();
    assert.equal((await finish("yt-soon", soon.state)).status, 200);
    await writeFile(mockMode, "keep-refresh\n");
    const callsBeforeRefresh = (await readCalls()).length;
    const refreshed = await fetch(`${base}/api/youtube/account`, { headers: authHeaders });
    const refreshedBody = await refreshed.json();
    assert.equal(refreshed.status, 200, JSON.stringify(refreshedBody));
    assert.equal(refreshedBody.refreshed, true);
    const refreshCalls = (await readCalls()).slice(callsBeforeRefresh);
    assert.equal(refreshCalls.some(call => call.grantType === "refresh_token" && call.refreshToken === SOON_REFRESH && !call.codeVerifier), true);
    const kept = accounts(await readDocument(), "youtube").find(account => account.providerAccountId === CHANNEL_ID);
    assert.equal(decryptCredential(kept.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(kept.refreshCredential), SOON_REFRESH);
    assert.equal(kept.needsReconnect, undefined);
    assert.equal(JSON.stringify(refreshedBody).includes(REFRESHED_TOKEN), false);
    assert.equal(JSON.stringify(refreshedBody).includes(SOON_REFRESH), false);

    const failing = await startGoogle();
    assert.equal((await finish("yt-fail", failing.state)).status, 200);
    const beforeFailure = accounts(await readDocument(), "youtube").find(account => account.providerAccountId === CHANNEL_ID);
    const beforeAccess = decryptCredential(beforeFailure.credential);
    const beforeRefresh = decryptCredential(beforeFailure.refreshCredential);
    await writeFile(mockMode, "fail\n");
    const failedRefresh = await fetch(`${base}/api/youtube/account`, { headers: authHeaders });
    const failedBody = await failedRefresh.json();
    assert.equal(failedRefresh.status, 200, JSON.stringify(failedBody));
    assert.match(failedBody.refreshError || "", /Google refresh rejected/);
    const failedAccount = accounts(await readDocument(), "youtube").find(account => account.providerAccountId === CHANNEL_ID);
    assert.equal(decryptCredential(failedAccount.credential), beforeAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), beforeRefresh);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || failedAccount.refreshError || "", /Google refresh rejected/);
    await writeFile(mockMode, "malformed\n");
    const malformedRefresh = await fetch(`${base}/api/youtube/account`, { headers: authHeaders });
    assert.equal(malformedRefresh.status, 200);
    const malformedAccount = accounts(await readDocument(), "youtube").find(account => account.providerAccountId === CHANNEL_ID);
    assert.equal(decryptCredential(malformedAccount.credential), beforeAccess);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), beforeRefresh);
    assert.equal(malformedAccount.needsReconnect, true);
    assert.equal(output.includes(beforeAccess), false);
    assert.equal(output.includes(beforeRefresh), false);

    await writeFile(mockMode, "ok\n");
    const businessStart = await startGoogle("business");
    assert.equal(businessStart.location.searchParams.get("scope"), BUSINESS_SCOPE);
    const businessCallback = await finish("gb-ok", businessStart.state);
    const businessText = await businessCallback.text();
    assert.equal(businessCallback.status, 200, businessText);
    assert.match(businessText, /1 Google Business Profile location discovered/);
    assert.equal(businessText.includes(BUSINESS_TOKEN), false);
    const businessLocation = accounts(await readDocument(), "google_business").find(account => account.providerAccountId === LOCATION_ID);
    const businessAuth = accounts(await readDocument(), "google_business_auth")[0];
    assert.equal(businessLocation?.status, "connected");
    assert.equal(decryptCredential(businessLocation.credential), BUSINESS_TOKEN);
    assert.equal(decryptCredential(businessLocation.refreshCredential), BUSINESS_REFRESH);
    assert.equal(decryptCredential(businessAuth.credential), BUSINESS_TOKEN);
    const businessReplay = await finish("gb-ok", businessStart.state);
    assert.equal(businessReplay.status, 400);
    assert.match(await businessReplay.text(), /already used/);

    await writeFile(mockMode, "locations-html\n");
    const htmlLocations = await startGoogle("business");
    const htmlLocationsResponse = await finish("gb-html-locations", htmlLocations.state);
    const htmlLocationsText = await htmlLocationsResponse.text();
    assert.equal(htmlLocationsResponse.status, 200, htmlLocationsText);
    assert.equal(htmlLocationsText.includes("<html>locations broke</html>"), false);
    assert.match(htmlLocationsText, /Google Business Profile/);
    const htmlAuth = accounts(await readDocument(), "google_business_auth").at(-1);
    assert.equal(htmlAuth?.status, "connected");
    assert.equal(decryptCredential(htmlAuth.credential), BUSINESS_TOKEN);

    const businessSoon = await startGoogle("business");
    assert.equal((await finish("gb-soon", businessSoon.state)).status, 200);
    const soonBusiness = accounts(await readDocument(), "google_business").find(account => decryptCredential(account.refreshCredential) === BUSINESS_SOON_REFRESH)
      || accounts(await readDocument(), "google_business_auth").find(account => decryptCredential(account.refreshCredential) === BUSINESS_SOON_REFRESH);
    assert.ok(soonBusiness);
    await writeFile(mockMode, "fail\n");
    const businessRefresh = await fetch(`${base}/api/google/business/readiness?refresh=1`, { headers: authHeaders });
    assert.equal(businessRefresh.status, 200, await businessRefresh.text());
    const businessCopies = walkRecords(await readDocument(), value => value.refreshCredential && value.oauthProvider === "google")
      .filter(account => {
        try { return decryptCredential(account.refreshCredential) === BUSINESS_SOON_REFRESH; } catch { return false; }
      });
    const businessRefreshCalls = (await readCalls()).filter(call => call.grantType === "refresh_token" && call.refreshToken === BUSINESS_SOON_REFRESH);
    assert.ok(businessCopies.length, "Google Business soon token was not stored");
    assert.ok(businessRefreshCalls.length, `Google Business refresh was not attempted ${JSON.stringify(businessCopies.map(account => ({ platform: account.platform, expires: account.tokenExpiresAt, needsReconnect: account.needsReconnect, status: account.status })))}`);
    assert.ok(businessCopies.every(account => decryptCredential(account.credential) === BUSINESS_SOON_TOKEN));
    assert.ok(businessCopies.some(account => account.needsReconnect === true), JSON.stringify(businessCopies.map(account => ({ platform: account.platform, needsReconnect: account.needsReconnect, status: account.status, error: account.lastTokenError || account.refreshError || "" }))));
    assert.equal((await readCalls()).some(call => call.blocked), false);
    assert.equal(output.includes(CLIENT_SECRET), false);
    assert.equal(output.includes(ACCESS_TOKEN), false);
    assert.equal(output.includes(BUSINESS_SOON_REFRESH), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
