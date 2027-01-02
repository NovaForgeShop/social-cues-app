// LinkedIn OAuth checks. Runs the real Social Cues server with a fake LinkedIn API.
// Does not call LinkedIn or any other outside service.
// Run from the repository root: node --test linkedin-oauth.contract.test.mjs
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
const CANONICAL_LINKEDIN_CALLBACK = "https://linkedin-dashboard.example.test/api/oauth/linkedin/callback";
const ENCRYPTION_KEY = "linkedin-oauth-test-encryption-key";
const SESSION_SECRET = "linkedin-oauth-test-session-secret";
const CLIENT_ID = "li-oauth-test-client-id";
const CLIENT_SECRET = "li-oauth-test-client-secret";
const ACCESS_TOKEN = "synthetic-li-access-ok";
const REFRESH_TOKEN = "synthetic-li-refresh-ok";
const SOON_TOKEN = "synthetic-li-access-soon";
const SOON_REFRESH = "synthetic-li-refresh-soon";
const REFRESHED_TOKEN = "synthetic-li-access-refreshed";
const NO_REFRESH_TOKEN = "synthetic-li-access-no-refresh";
const MEMBER_ID = "li-member-1001";
const NO_REFRESH_MEMBER = "li-member-norefresh";
const ORG_MEMBER = "li-member-org";
const ORG_ACCESS = "synthetic-li-access-org-html";
const SIXTY_DAYS = 60 * 24 * 60 * 60;
const YEAR_SECONDS = 365 * 24 * 60 * 60;
const SOON_SECONDS = 120;
const HUGE_ACCESS_SECONDS = 90 * 24 * 60 * 60 + 1;
const HUGE_REFRESH_SECONDS = 400 * 24 * 60 * 60 + 1;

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

function linkedInAccounts(document) {
  return walkRecords(document, value => value.platform === "linkedin" && value.oauthProvider === "linkedin" && value.providerAccountId);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "LINKEDIN_OAUTH_MOCK_LOG", "LINKEDIN_OAUTH_MOCK_MODE"].includes(name)) {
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

test("LinkedIn redirect URI is canonical, state is owner-bound, and the confidential grant does not use PKCE", () => {
  const redirect = block(serverSource, "function linkedInRedirectUri()", "function patreonRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(linkedInPublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/linkedin\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  const authorize = block(serverSource, "function linkedInOAuthUrl(", "function patreonOAuthUrl(");
  assert.match(authorize, /3-legged/);
  assert.doesNotMatch(authorize, /code_challenge:|code_verifier:/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/linkedin/start"', 'url.pathname === "/api/oauth/linkedin/callback"');
  assert.match(start, /if \(!session\?\.user\) return html\(res, 401/);
  assert.match(start, /opaque: true/);
  assert.match(start, /linkedInOAuthSetupPage\(\)/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const connect = block(serverSource, 'provider === "linkedin"', 'provider === "twitch"');
  assert.match(connect, /if \(!session\?\.user\) return json\(res, 401/);
  assert.match(connect, /opaque: true/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/linkedin/callback"', 'url.pathname === "/api/oauth/patreon/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /if \(error \|\| !code\)/);
  assert.match(callback, /await saveModel\(sharedModel\)/);
  assert.match(callback, /oauthCancelledBody\("LinkedIn"/);
  assert.match(callback, /oauthStateRejectedBody\("LinkedIn"/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"LinkedIn\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"LinkedIn\""));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("No LinkedIn code received"));
  const exchange = block(serverSource, "async function exchangeLinkedInCode(", "async function noteLinkedInRefreshFailure(");
  assert.doesNotMatch(exchange, /code_verifier/);
  assert.match(exchange, /readLinkedInJson/);
  assert.match(exchange, /LinkedIn token exchange returned no access token/);
  assert.match(exchange, /LinkedIn token exchange returned an unusable expiry/);
  assert.match(exchange, /LinkedIn token exchange returned an unusable refresh expiry/);
  assert.match(exchange, /LinkedIn token exchange returned an unusable response/);
  assert.match(exchange, /LinkedIn member profile did not return a provider account id/);
  assert.match(exchange, /linkedInAccessTokenExpiresAt/);
  const refresh = block(serverSource, "async function noteLinkedInRefreshFailure(", "function tokenForXAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /restoreLinkedInAccountSnapshot\(account, previous\)/);
  assert.match(refresh, /account\.needsReconnect = true/);
  assert.match(refresh, /LinkedIn refresh token is missing/);
  assert.ok(refresh.indexOf("linkedInAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  assert.match(serverSource, /function tokenForLinkedInAccount\(account\) \{\s*return decryptedToken\(account\?\.credential \|\| account\?\.token\);/);
  assert.match(serverSource, /function refreshTokenForLinkedInAccount\(account\) \{\s*return decryptedToken\(account\?\.refreshCredential \|\| account\?\.refreshToken\);/);
  assert.equal(serverSource.includes('"/api/oauth/linkedin/debug'), false);
  assert.equal(serverSource.includes('"/api/oauth/linkedin/diagnostic'), false);
  assert.equal(serverSource.includes('"/api/linkedin/debug'), false);
});

test("LinkedIn OAuth fails closed until the client id and secret are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "linkedin-oauth-missing-"));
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
      LINKEDIN_PUBLIC_APP_URL: "https://linkedin-dashboard.example.test",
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
    for (const route of ["/api/oauth/linkedin/start", "/api/oauth/connect-url?provider=linkedin"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const text = await start.text();
      assert.equal(start.status, 401, `${route} ${text}`);
      assert.equal(start.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes("linkedin.com"), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
    }
    const postStart = await fetch(`${base}/api/oauth/start`, { method: "POST", headers: hostileHeaders });
    assert.equal(postStart.status, 404);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "LinkedIn Setup Owner",
        email: `barton.cory.m+li-missing-${Date.now()}@gmail.com`,
        password: "li-oauth-password-2026",
        workspaceName: "LinkedIn Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/linkedin/start`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 200, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /LinkedIn application credentials needed/);
    assert.match(setupText, /LINKEDIN_CLIENT_ID/);
    assert.match(setupText, /LINKEDIN_CLIENT_SECRET/);
    assert.match(setupText, /https:\/\/linkedin-dashboard\.example\.test\/api\/oauth\/linkedin\/callback/);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("127.0.0.1:9"), false);
    assert.equal(setupText.includes("linkedin.com"), false);
    assert.equal(setupText.includes("<img"), false);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=linkedin`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409);
    assert.equal(connectBody.ok, false);
    assert.deepEqual(connectBody.missingEnv, ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"]);
    assert.equal(connectBody.url, undefined);
    assert.equal(JSON.stringify(connectBody).includes("linkedin.com"), false);
    assert.equal(JSON.stringify(connectBody).includes("attacker.example"), false);
    assert.equal(output.text.includes("linkedin.com"), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("LinkedIn callback, refresh, malformed replies, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "linkedin-oauth-"));
  const mockLog = path.join(dataDir, "linkedin-mock.ndjson");
  const mockMode = path.join(dataDir, "linkedin-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "keep-refresh\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.LINKEDIN_OAUTH_MOCK_LOG || "";
const modePath = process.env.LINKEDIN_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const memberId = "${MEMBER_ID}";
const expectedSecret = "${CLIENT_SECRET}";

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function tokenBody(accessToken, refreshToken, expiresIn, refreshExpiresIn = ${YEAR_SECONDS}, scope = "openid profile email") {
  const body = {
    access_token: accessToken,
    expires_in: expiresIn,
    scope,
    token_type: "Bearer"
  };
  if (refreshToken) body.refresh_token = refreshToken;
  if (refreshExpiresIn !== null && refreshExpiresIn !== undefined && refreshToken) body.refresh_token_expires_in = refreshExpiresIn;
  return body;
}

function memberBody(sub) {
  return {
    sub,
    name: "Social Cues Member",
    given_name: "Social",
    family_name: "Cues",
    email: "member@example.test"
  };
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "www.linkedin.com" && target.hostname !== "api.linkedin.com") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    const contentType = headers.get("content-type") || "";
    const form = contentType.includes("application/x-www-form-urlencoded") ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    const presentedSecret = form.get("client_secret") || "";
    await record({
      path: target.pathname,
      method,
      grantType: form.get("grant_type") || "",
      redirectUri: form.get("redirect_uri") || "",
      code: form.get("code") || "",
      codeVerifier: form.get("code_verifier") || "",
      hasRefreshToken: Boolean(form.get("refresh_token")),
      hasClientSecret: Boolean(presentedSecret),
      clientSecretMatches: presentedSecret ? presentedSecret === expectedSecret : false
    });
    if (target.hostname === "www.linkedin.com" && target.pathname === "/oauth/v2/authorization") {
      throw new Error("LinkedIn authorize host must not be called by the server");
    }
    if (target.pathname === "/oauth/v2/accessToken") {
      if (presentedSecret !== expectedSecret) return jsonResponse({ error: "invalid_client", error_description: "client authentication failed" }, 401);
      const mode = (await readFile(modePath, "utf8").catch(() => "keep-refresh")).trim();
      const grantType = form.get("grant_type") || "";
      if (grantType === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "invalid_grant", error_description: "LinkedIn refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (mode === "empty") return new Response("", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "bad-expiry") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "", "nope", null));
        if (mode === "keep-refresh") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "", ${SOON_SECONDS}, null));
        return jsonResponse({ error: "invalid_request", error_description: "unexpected refresh mode" }, 400);
      }
      if (form.get("redirect_uri") !== "${CANONICAL_LINKEDIN_CALLBACK}") {
        return jsonResponse({ error: "invalid_request", error_description: "redirect mismatch" }, 400);
      }
      const code = form.get("code") || "";
      if (code === "li-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "li-empty") return new Response("", { status: 200 });
      if (code === "li-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "li-no-token") return jsonResponse({ token_type: "Bearer", scope: "openid profile email" });
      if (code === "li-html-error") return jsonResponse({ error: "access_denied", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "li-bad-expiry") return jsonResponse(tokenBody("synthetic-li-access-bad-expiry", "synthetic-li-refresh-bad", "nope"));
      if (code === "li-zero-expiry") return jsonResponse(tokenBody("synthetic-li-access-zero", "synthetic-li-refresh-zero", 0));
      if (code === "li-huge-expiry") return jsonResponse(tokenBody("synthetic-li-access-huge", "synthetic-li-refresh-huge", ${HUGE_ACCESS_SECONDS}));
      if (code === "li-bad-refresh-expiry") return jsonResponse(tokenBody("synthetic-li-access-bad-refresh", "synthetic-li-refresh-bad-expiry", ${SIXTY_DAYS}, "nope"));
      if (code === "li-huge-refresh-expiry") return jsonResponse(tokenBody("synthetic-li-access-huge-refresh", "synthetic-li-refresh-huge-expiry", ${SIXTY_DAYS}, ${HUGE_REFRESH_SECONDS}));
      if (code === "li-no-user") return jsonResponse(tokenBody("synthetic-li-access-no-user", "synthetic-li-refresh-no-user", ${SIXTY_DAYS}));
      if (code === "li-bad-user") return jsonResponse(tokenBody("synthetic-li-access-bad-user", "synthetic-li-refresh-bad-user", ${SIXTY_DAYS}));
      if (code === "li-org-html") return jsonResponse(tokenBody("${ORG_ACCESS}", "synthetic-li-refresh-org", ${SIXTY_DAYS}, ${YEAR_SECONDS}, "openid profile email rw_organization_admin"));
      if (code === "li-no-refresh") return jsonResponse({ access_token: "${NO_REFRESH_TOKEN}", expires_in: ${SOON_SECONDS}, scope: "openid profile email", token_type: "Bearer" });
      if (code === "li-soon") return jsonResponse(tokenBody("${SOON_TOKEN}", "${SOON_REFRESH}", ${SOON_SECONDS}));
      if (code === "li-ok") return jsonResponse(tokenBody("${ACCESS_TOKEN}", "${REFRESH_TOKEN}", ${SIXTY_DAYS}));
      return jsonResponse({ error: "invalid_request", error_description: "unknown synthetic code" }, 400);
    }
    if (target.pathname === "/v2/userinfo") {
      const authorization = headers.get("authorization") || "";
      if (authorization.includes("synthetic-li-access-bad-user")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (authorization.includes("synthetic-li-access-no-user")) return jsonResponse({ name: "Missing subject" });
      if (authorization.includes("${ORG_ACCESS}")) return jsonResponse(memberBody("${ORG_MEMBER}"));
      if (authorization.includes("${NO_REFRESH_TOKEN}")) return jsonResponse(memberBody("${NO_REFRESH_MEMBER}"));
      if (!authorization.startsWith("Bearer ")) return jsonResponse({ status: 401, message: "missing token" }, 401);
      return jsonResponse(memberBody(memberId));
    }
    if (target.pathname === "/rest/organizationAcls") {
      return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
    }
    return jsonResponse({ status: 404, message: "unexpected LinkedIn path" }, 404);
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
      LINKEDIN_PUBLIC_APP_URL: "https://linkedin-dashboard.example.test",
      LINKEDIN_CLIENT_ID: CLIENT_ID,
      LINKEDIN_CLIENT_SECRET: CLIENT_SECRET,
      LINKEDIN_OIDC_PRODUCT_GRANTED: "1",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      LINKEDIN_OAUTH_MOCK_LOG: mockLog,
      LINKEDIN_OAUTH_MOCK_MODE: mockMode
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

  async function storedLinkedInAccount(providerAccountId = "") {
    const accounts = linkedInAccounts(await readDocument()).filter(account => !providerAccountId || account.providerAccountId === providerAccountId);
    assert.ok(accounts.length >= 1, `LinkedIn account was not stored${providerAccountId ? ` for ${providerAccountId}` : ""}`);
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const loggedOutStart = await fetch(`${base}/api/oauth/linkedin/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    const loggedOutConnect = await fetch(`${base}/api/oauth/connect-url?provider=linkedin`, { headers: hostileHeaders });
    assert.equal(loggedOutConnect.status, 401);
    assert.equal((await readCalls()).length, 0);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/linkedin/callback?code=li-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /LinkedIn wasn(?:'|&#39;)t connected/);
    assert.match(badText, /already used/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "LinkedIn Owner",
        email: `barton.cory.m+li-oauth-${Date.now()}@gmail.com`,
        password: "li-oauth-password-2026",
        workspaceName: "LinkedIn OAuth Workspace"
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
        name: "LinkedIn Other",
        email: `barton.cory.m+li-oauth-other-${Date.now()}@gmail.com`,
        password: "li-oauth-password-2026",
        workspaceName: "LinkedIn Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startLinkedIn(route = "/api/oauth/linkedin/start") {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      const isConnect = route.includes("connect-url");
      const bodyText = await start.text();
      assert.equal(start.status, isConnect ? 200 : 302, bodyText);
      const location = new URL(isConnect ? JSON.parse(bodyText).url : start.headers.get("location"));
      assert.equal(location.origin, "https://www.linkedin.com");
      assert.equal(location.pathname, "/oauth/v2/authorization");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_LINKEDIN_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
      assert.equal(location.searchParams.get("response_type"), "code");
      assert.equal(location.searchParams.get("scope"), "openid profile email");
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
      const record = walkRecords(document, value => value.provider === "linkedin" && value.state === state)[0];
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.redirectUri, CANONICAL_LINKEDIN_CALLBACK);
      assert.equal(record?.codeVerifier, undefined);
      return state;
    }

    async function finishLinkedIn(code, state, headers = authHeaders) {
      return fetch(`${base}/api/oauth/linkedin/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { headers });
    }

    const connectState = await startLinkedIn("/api/oauth/connect-url?provider=linkedin");
    const directState = await startLinkedIn();
    assert.notEqual(connectState, directState);

    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishLinkedIn("li-ok", directState);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /LinkedIn connected with 1 selectable identity/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(CLIENT_SECRET), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /oauth/v2/accessToken",
      "GET /v2/userinfo"
    ]);
    assert.equal(okCalls[0].redirectUri, CANONICAL_LINKEDIN_CALLBACK);
    assert.equal(okCalls[0].code, "li-ok");
    assert.equal(okCalls[0].codeVerifier, "");
    assert.equal(okCalls[0].grantType, "authorization_code");
    assert.equal(okCalls[0].hasClientSecret, true);
    assert.equal(okCalls[0].clientSecretMatches, true);
    const stored = await storedLinkedInAccount(MEMBER_ID);
    assert.equal(stored.providerAccountId, MEMBER_ID);
    assert.equal(stored.handle, "Social Cues Member");
    assert.equal(stored.status, "connected");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(secondsUntil(stored.tokenExpiresAt) > SIXTY_DAYS - 120 && secondsUntil(stored.tokenExpiresAt) < SIXTY_DAYS + 30, stored.tokenExpiresAt);
    assert.ok(secondsUntil(stored.refreshTokenExpiresAt) > YEAR_SECONDS - 120 && secondsUntil(stored.refreshTokenExpiresAt) < YEAR_SECONDS + 30, stored.refreshTokenExpiresAt);
    const status = await fetch(`${base}/api/oauth/linkedin/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.connectionState, "connected");
    assert.equal(statusBody.redirectUri, CANONICAL_LINKEDIN_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes(CLIENT_SECRET), false);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(statusBody).includes(REFRESH_TOKEN), false);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishLinkedIn("li-ok", directState);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const loggedOutState = await startLinkedIn();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOutCallback = await finishLinkedIn("li-ok", loggedOutState, hostileHeaders);
    const loggedOutText = await loggedOutCallback.text();
    assert.equal(loggedOutCallback.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishLinkedIn("li-ok", loggedOutState);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /LinkedIn connected with 1 selectable identity/);

    const wrongOwnerState = await startLinkedIn();
    const wrongOwner = await finishLinkedIn("li-ok", wrongOwnerState, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);

    for (const [code, pattern] of [
      ["li-null", /wasn(?:'|&#39;)t connected/],
      ["li-empty", /wasn(?:'|&#39;)t connected/],
      ["li-html", /wasn(?:'|&#39;)t connected/],
      ["li-no-token", /wasn(?:'|&#39;)t connected/],
      ["li-html-error", /wasn(?:'|&#39;)t connected/],
      ["li-bad-expiry", /wasn(?:'|&#39;)t connected/],
      ["li-zero-expiry", /wasn(?:'|&#39;)t connected/],
      ["li-huge-expiry", /wasn(?:'|&#39;)t connected/],
      ["li-bad-refresh-expiry", /wasn(?:'|&#39;)t connected/],
      ["li-huge-refresh-expiry", /wasn(?:'|&#39;)t connected/],
      ["li-no-user", /wasn(?:'|&#39;)t connected/],
      ["li-bad-user", /wasn(?:'|&#39;)t connected/]
    ]) {
      const attempt = await startLinkedIn();
      const response = await finishLinkedIn(code, attempt);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}`);
      assert.match(text, pattern, `${code}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</div>"))}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-li-access-bad-expiry",
      "synthetic-li-access-zero",
      "synthetic-li-access-huge",
      "synthetic-li-access-bad-refresh",
      "synthetic-li-access-huge-refresh",
      "synthetic-li-access-no-user",
      "synthetic-li-access-bad-user",
      CLIENT_SECRET
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    const orgState = await startLinkedIn();
    const callsBeforeOrg = (await readCalls()).length;
    const orgCallback = await finishLinkedIn("li-org-html", orgState);
    const orgText = await orgCallback.text();
    assert.equal(orgCallback.status, 200, orgText);
    assert.match(orgText, /LinkedIn connected with 1 selectable identity/);
    assert.equal(orgText.includes("<img"), false);
    assert.equal(child.exitCode, null, output.text);
    const orgCalls = (await readCalls()).slice(callsBeforeOrg);
    assert.equal(orgCalls.some(call => call.path === "/rest/organizationAcls"), true);
    const orgAccount = await storedLinkedInAccount(ORG_MEMBER);
    assert.equal(orgAccount.status, "connected");
    assert.equal(decryptCredential(orgAccount.credential), ORG_ACCESS);

    const cancelledState = await startLinkedIn();
    const cancelledResponse = await fetch(`${base}/api/oauth/linkedin/callback?error=access_denied&error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelledState)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /LinkedIn wasn(?:'|&#39;)t connected/);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes("onerror"), false);
    assert.equal(cancelledText.includes("<img"), false);
    const cancelledMatches = walkRecords(await readDocument(), value => value.provider === "linkedin" && value.state === cancelledState);
    assert.equal(cancelledMatches.some(item => item.ownerUserId), false);
    assert.equal(cancelledMatches.some(item => item.expiresAt && !item.ownerUserId), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishLinkedIn("li-ok", cancelledState);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const providerErrorState = await startLinkedIn();
    const providerError = await fetch(`${base}/api/oauth/linkedin/callback?error=access_denied&error_description=${encodeURIComponent("provider said <b>no</b>")}&state=${encodeURIComponent(providerErrorState)}`, {
      headers: authHeaders
    });
    const providerErrorText = await providerError.text();
    assert.match(providerErrorText, /LinkedIn wasn(?:'|&#39;)t connected/);
    assert.equal(providerErrorText.includes("provider said"), false);
    assert.equal(providerErrorText.includes("<b>"), false);
    const providerErrorReplay = await finishLinkedIn("li-ok", providerErrorState);
    assert.equal(providerErrorReplay.status, 400);
    assert.match(await providerErrorReplay.text(), /already used/);

    const missingCodeState = await startLinkedIn();
    const missingCodeResponse = await fetch(`${base}/api/oauth/linkedin/callback?state=${encodeURIComponent(missingCodeState)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No LinkedIn code received/);
    const missingCodeReplay = await finishLinkedIn("li-ok", missingCodeState);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);

    const soonState = await startLinkedIn();
    const soonCallback = await finishLinkedIn("li-soon", soonState);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /LinkedIn connected with 1 selectable identity/);
    const soonAccount = await storedLinkedInAccount(MEMBER_ID);
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(secondsUntil(soonAccount.tokenExpiresAt) > 60 && secondsUntil(soonAccount.tokenExpiresAt) < 180, soonAccount.tokenExpiresAt);

    const refreshed = await fetch(`${base}/api/oauth/linkedin/status`, { headers: authHeaders });
    assert.equal(refreshed.status, 200, await refreshed.text());
    const refreshCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].codeVerifier, "");
    assert.equal(refreshCalls[0].hasRefreshToken, true);
    assert.equal(refreshCalls[0].hasClientSecret, true);
    const refreshedAccount = await storedLinkedInAccount(MEMBER_ID);
    assert.equal(decryptCredential(refreshedAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(refreshedAccount.refreshCredential), SOON_REFRESH);
    assert.equal(refreshedAccount.status, "connected");
    assert.equal(refreshedAccount.needsReconnect, undefined);

    await writeFile(mockMode, "fail\n");
    const stableAccess = decryptCredential(refreshedAccount.credential);
    const stableRefresh = decryptCredential(refreshedAccount.refreshCredential);
    const failed = await fetch(`${base}/api/oauth/linkedin/status`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.equal(failedBody.connectionState, "needs-reconnect");
    assert.equal(child.exitCode, null, output.text);
    const failedAccount = await storedLinkedInAccount(MEMBER_ID);
    assert.equal(decryptCredential(failedAccount.credential), stableAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), stableRefresh);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || failedAccount.refreshError || "", /LinkedIn refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");

    await writeFile(mockMode, "malformed\n");
    const malformed = await fetch(`${base}/api/oauth/linkedin/status`, { headers: authHeaders });
    assert.equal(malformed.status, 200, await malformed.text());
    assert.equal(child.exitCode, null, output.text);
    const malformedAccount = await storedLinkedInAccount(MEMBER_ID);
    assert.equal(decryptCredential(malformedAccount.credential), stableAccess);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), stableRefresh);

    await writeFile(mockMode, "html\n");
    const htmlRefresh = await fetch(`${base}/api/oauth/linkedin/status`, { headers: authHeaders });
    assert.equal(htmlRefresh.status, 200, await htmlRefresh.text());
    assert.equal(child.exitCode, null, output.text);
    const htmlAccount = await storedLinkedInAccount(MEMBER_ID);
    assert.equal(decryptCredential(htmlAccount.credential), stableAccess);
    assert.equal(decryptCredential(htmlAccount.refreshCredential), stableRefresh);
    assert.equal(htmlAccount.needsReconnect, true);

    await writeFile(mockMode, "empty\n");
    const emptyRefresh = await fetch(`${base}/api/oauth/linkedin/status`, { headers: authHeaders });
    assert.equal(emptyRefresh.status, 200, await emptyRefresh.text());
    assert.equal(child.exitCode, null, output.text);
    const emptyAccount = await storedLinkedInAccount(MEMBER_ID);
    assert.equal(decryptCredential(emptyAccount.credential), stableAccess);
    assert.equal(decryptCredential(emptyAccount.refreshCredential), stableRefresh);

    const callsBeforeNoRefresh = (await readCalls()).filter(call => call.grantType === "refresh_token").length;
    const noRefreshState = await startLinkedIn();
    const noRefreshCallback = await finishLinkedIn("li-no-refresh", noRefreshState);
    assert.equal(noRefreshCallback.status, 200, await noRefreshCallback.text());
    const noRefreshAccount = await storedLinkedInAccount(NO_REFRESH_MEMBER);
    assert.equal(decryptCredential(noRefreshAccount.credential), NO_REFRESH_TOKEN);
    assert.equal(noRefreshAccount.refreshCredential || null, null);
    const noRefreshStatus = await fetch(`${base}/api/oauth/linkedin/status`, { headers: authHeaders });
    const noRefreshBody = await noRefreshStatus.json();
    assert.equal(noRefreshStatus.status, 200, JSON.stringify(noRefreshBody));
    assert.equal(noRefreshBody.connectionState, "needs-reconnect");
    assert.equal(child.exitCode, null, output.text);
    const noRefreshAfter = await storedLinkedInAccount(NO_REFRESH_MEMBER);
    assert.equal(decryptCredential(noRefreshAfter.credential), NO_REFRESH_TOKEN);
    assert.equal(noRefreshAfter.refreshCredential || null, null);
    assert.equal(noRefreshAfter.needsReconnect, true);
    assert.match(noRefreshAfter.lastTokenError || noRefreshAfter.refreshError || "", /refresh token is missing/);
    assert.equal((await readCalls()).filter(call => call.grantType === "refresh_token").length, callsBeforeNoRefresh);
    assert.equal(JSON.stringify(await readDocument()).includes(CLIENT_SECRET), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
