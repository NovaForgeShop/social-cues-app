// Patreon OAuth checks. Runs the real Social Cues server with a fake Patreon API.
// Does not call Patreon or any other outside service.
// Run from the repository root: node --test patreon-oauth.contract.test.mjs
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
const CANONICAL_PATREON_CALLBACK = "https://socialcuesapp.com/api/oauth/patreon/callback";
const PATREON_PUBLIC_CALLBACK = "https://patreon-dashboard.example.test/api/oauth/patreon/callback";
const ENCRYPTION_KEY = "patreon-oauth-test-encryption-key";
const SESSION_SECRET = "patreon-oauth-test-session-secret";
const ACCESS_TOKEN = "synthetic-patreon-access-ok";
const REFRESH_TOKEN = "synthetic-patreon-refresh-ok";
const SOON_TOKEN = "synthetic-patreon-access-soon";
const SOON_REFRESH = "synthetic-patreon-refresh-soon";
const REFRESHED_TOKEN = "synthetic-patreon-access-refreshed";
const REFRESHED_REFRESH = "synthetic-patreon-refresh-refreshed";
const CAMPAIGN_ID = "campaign-1";
const PATREON_SCOPES = "identity campaigns campaigns.members campaigns.posts w:campaigns.webhook";
const MONTH_SECONDS = 2678400;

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

function patreonAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "patreon" && value.oauthProvider === "patreon") found.push(value);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "PATREON_OAUTH_MOCK_LOG", "PATREON_OAUTH_MOCK_MODE"].includes(name)) {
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

test("Patreon redirect URI is canonical and the callback refuses signed recovery", () => {
  const redirect = block(serverSource, "function patreonRedirectUri()", "function twitchRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(patreonPublicAppUrl\)/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  assert.match(serverSource, /const patreonPublicAppUrl = \(process\.env\.PATREON_PUBLIC_APP_URL \|\| publicAppUrl\)/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/patreon/callback"', 'url.pathname === "/api/oauth/shopify/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /oauthStateRejectedBody/);
  assert.match(callback, /oauthCancelledBody/);
  assert.match(callback, /if \(error \|\| !code\)/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"Patreon\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"Patreon\""));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("No Patreon code received"));
  assert.match(callback, /token\.expiresAt/);
  assert.doesNotMatch(callback, /Number\(token\.expiresIn\)/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/patreon/start"', 'url.pathname === "/api/oauth/patreon/callback"');
  assert.match(start, /opaque: true/);
  const refresh = block(serverSource, "async function refreshPatreonAccount(", "async function refreshDiscordAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.ok(refresh.indexOf("patreonAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /account\.credential = previous\.credential/);
  assert.match(refresh, /account\.refreshCredential = previous\.refreshCredential/);
  const exchange = block(serverSource, "async function exchangePatreonCode(", "async function exchangeTwitchCode(");
  assert.match(exchange, /Patreon token exchange returned no access token/);
  assert.match(exchange, /Patreon token exchange returned an unusable expiry/);
  assert.match(exchange, /Patreon token exchange returned an unusable response/);
  assert.match(exchange, /patreonAccessTokenExpiresAt\(token\.expires_in\)/);
  const api = block(serverSource, "async function patreonApi(", "function validPatreonWebhookSignature(");
  assert.match(api, /Patreon API returned an unusable response/);
});

test("Patreon callback, refresh, malformed replies, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "patreon-oauth-"));
  const mockLog = path.join(dataDir, "patreon-mock.ndjson");
  const mockMode = path.join(dataDir, "patreon-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "ok\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.PATREON_OAUTH_MOCK_LOG || "";
const modePath = process.env.PATREON_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function identityBody() {
  return {
    data: {
      id: "creator-1",
      type: "user",
      attributes: { full_name: "Social Cues", vanity: "socialcues" }
    },
    included: [{
      id: "${CAMPAIGN_ID}",
      type: "campaign",
      attributes: { creation_name: "Social Cues membership", vanity: "socialcues", patron_count: 3 }
    }]
  };
}

function tokenBody(accessToken, refreshToken, expiresIn) {
  return {
    token_type: "Bearer",
    expires_in: expiresIn,
    access_token: accessToken,
    refresh_token: refreshToken,
    scope: "${PATREON_SCOPES}"
  };
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "www.patreon.com") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const body = method === "POST" ? new URLSearchParams(String(init.body || "")) : new URLSearchParams();
    const pathName = target.pathname;
    await record({
      path: pathName,
      method,
      grantType: body.get("grant_type") || "",
      redirectUri: body.get("redirect_uri") || "",
      code: body.get("code") || "",
      refreshToken: body.get("refresh_token") || "",
      accessToken: String(init.headers?.Authorization || init.headers?.authorization || "").replace(/^Bearer\\s+/i, "")
    });
    const mode = (await readFile(modePath, "utf8").catch(() => "ok")).trim();
    if (pathName.startsWith("/api/oauth2/v2")) {
      if (mode === "html-api") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 200, headers: { "Content-Type": "text/html" } });
      if (mode === "null-api") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      const bearer = String(init.headers?.Authorization || init.headers?.authorization || "").replace(/^Bearer\\s+/i, "");
      if (bearer === "synthetic-patreon-access-no-identity") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (pathName === "/api/oauth2/v2/identity") return jsonResponse(identityBody());
      if (pathName === "/api/oauth2/v2/campaigns") return jsonResponse({ data: identityBody().included, included: [] });
      if (pathName.includes("/members") || pathName.includes("/posts")) return jsonResponse({ data: [], included: [], meta: { pagination: { cursors: {} } } });
      return jsonResponse({ errors: [{ status: "404", title: "unexpected Patreon path" }] }, 404);
    }
    if (pathName === "/api/oauth2/token") {
      if (body.get("grant_type") === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "invalid_grant", error_description: "Patreon refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "html") return new Response("<html>refresh failed</html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (body.get("refresh_token") !== "${SOON_REFRESH}" && body.get("refresh_token") !== "${REFRESHED_REFRESH}") {
          return jsonResponse({ error: "invalid_grant", error_description: "unexpected synthetic refresh token" }, 400);
        }
        if (mode === "keep-refresh") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "", 30));
        return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "${REFRESHED_REFRESH}", "30"));
      }
      const code = body.get("code") || "";
      if (body.get("redirect_uri") !== "${CANONICAL_PATREON_CALLBACK}") {
        return jsonResponse({ error: "invalid_request", error_description: "redirect mismatch" }, 400);
      }
      if (code === "patreon-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "patreon-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "patreon-no-token") return jsonResponse({ token_type: "Bearer", expires_in: ${MONTH_SECONDS}, scope: "${PATREON_SCOPES}" });
      if (code === "patreon-bad-expiry") return jsonResponse(tokenBody("synthetic-patreon-access-bad-expiry", "synthetic-patreon-refresh-bad-expiry", "nope"));
      if (code === "patreon-zero-expiry") return jsonResponse(tokenBody("synthetic-patreon-access-zero", "synthetic-patreon-refresh-zero", 0));
      if (code === "patreon-huge-expiry") return jsonResponse(tokenBody("synthetic-patreon-access-huge", "synthetic-patreon-refresh-huge", ${MONTH_SECONDS} * 1000));
      if (code === "patreon-html-error") return jsonResponse({ error: "invalid_request", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "patreon-no-identity") return jsonResponse(tokenBody("synthetic-patreon-access-no-identity", "synthetic-patreon-refresh-no-identity", ${MONTH_SECONDS}));
      if (code === "patreon-soon") return jsonResponse(tokenBody("${SOON_TOKEN}", "${SOON_REFRESH}", 30));
      if (code === "patreon-ok") return jsonResponse(tokenBody("${ACCESS_TOKEN}", "${REFRESH_TOKEN}", "${MONTH_SECONDS}"));
      return jsonResponse({ error: "invalid_request", error_description: "unknown synthetic code" }, 400);
    }
    return jsonResponse({ errors: [{ title: "unexpected Patreon path" }] }, 404);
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
      PATREON_CLIENT_ID: "patreon-oauth-test-client-id",
      PATREON_CLIENT_SECRET: "patreon-oauth-test-client-secret",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      PATREON_OAUTH_MOCK_LOG: mockLog,
      PATREON_OAUTH_MOCK_MODE: mockMode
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

  async function storedPatreonAccount() {
    const accounts = patreonAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Patreon account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const status = await fetch(`${base}/api/patreon/readiness`, { headers: hostileHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.redirectUri, CANONICAL_PATREON_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes("attacker.example"), false);
    assert.equal(JSON.stringify(statusBody).includes("127.0.0.1:9"), false);
    assert.equal(statusBody.scopes.includes("campaigns.members[email]"), false);
    assert.equal(statusBody.scopes.includes("campaigns.members.address"), false);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/patreon/callback?code=patreon-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /Patreon wasn(?:'|&#39;)t connected/);
    assert.match(badText, /already used/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Patreon Owner",
        email: `barton.cory.m+patreon-oauth-${Date.now()}@gmail.com`,
        password: "patreon-oauth-password-2026",
        workspaceName: "Patreon OAuth Workspace"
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
        name: "Patreon Other",
        email: `barton.cory.m+patreon-oauth-other-${Date.now()}@gmail.com`,
        password: "patreon-oauth-password-2026",
        workspaceName: "Patreon Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startPatreon(headers = authHeaders) {
      const start = await fetch(`${base}/api/oauth/patreon/start`, { redirect: "manual", headers });
      assert.equal(start.status, 302, await start.text());
      const location = new URL(start.headers.get("location"));
      assert.equal(location.hostname, "www.patreon.com");
      assert.equal(location.pathname, "/oauth2/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_PATREON_CALLBACK);
      assert.equal(location.searchParams.get("scope"), PATREON_SCOPES);
      assert.equal(location.searchParams.get("scope").includes("campaigns.members[email]"), false);
      assert.equal(location.href.includes("attacker.example"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      const document = await readDocument();
      const record = (document.shared?.oauthStates || []).find(item => item.state === state && item.provider === "patreon");
      assert.ok(record, "Patreon state was not stored");
      return { state, location, record };
    }

    async function finishPatreon(code, state, headers = authHeaders, extra = "") {
      return fetch(`${base}/api/oauth/patreon/callback?${extra}code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
        headers
      });
    }

    const readStart = await startPatreon();
    assert.equal(readStart.record.ownerUserId, ownerId);
    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishPatreon("patreon-ok", readStart.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200);
    assert.match(okText, /Patreon connected with 1 selectable creator asset/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(REFRESH_TOKEN), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /api/oauth2/token",
      "GET /api/oauth2/v2/identity",
      "GET /api/oauth2/v2/campaigns"
    ]);
    assert.equal(okCalls[0].grantType, "authorization_code");
    assert.equal(okCalls[0].redirectUri, CANONICAL_PATREON_CALLBACK);
    assert.equal(okCalls[0].code, "patreon-ok");
    const stored = await storedPatreonAccount();
    assert.equal(stored.providerAccountId, CAMPAIGN_ID);
    assert.equal(stored.handle, "@socialcues");
    assert.equal(stored.status, "connected");
    assert.equal(stored.credential?.alg, "aes-256-gcm");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(daysUntil(stored.tokenExpiresAt) > 30 && daysUntil(stored.tokenExpiresAt) < 32, stored.tokenExpiresAt);
    assert.deepEqual(stored.scopes, PATREON_SCOPES.split(" "));
    assert.equal(JSON.stringify(await readDocument()).includes(ACCESS_TOKEN), false);

    for (const route of ["/api/patreon/identity", "/api/patreon/campaigns", `/api/patreon/members`, `/api/patreon/posts`]) {
      for (const mode of ["html-api", "null-api"]) {
        await writeFile(mockMode, `${mode}\n`);
        const response = await fetch(`${base}${route}`, { headers: authHeaders });
        const responseText = await response.text();
        assert.equal(response.status, 502, `${mode} ${route} status ${response.status}: ${responseText}`);
        assert.match(responseText, /unusable response/);
        assert.equal(responseText.includes("<img"), false);
        assert.equal(child.exitCode, null, `${mode} ${route} crashed the server\n${output.text}`);
      }
    }
    await writeFile(mockMode, "ok\n");
    assert.equal(decryptCredential((await storedPatreonAccount()).credential), ACCESS_TOKEN);
    assert.equal(decryptCredential((await storedPatreonAccount()).refreshCredential), REFRESH_TOKEN);

    const stopped = await startPatreon();
    const stoppedResponse = await fetch(`${base}/api/oauth/patreon/callback?error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(stopped.state)}`, {
      headers: authHeaders
    });
    const stoppedText = await stoppedResponse.text();
    assert.equal(stoppedResponse.status, 200);
    assert.equal(stoppedText.includes("<img"), false);
    assert.equal(stoppedText.includes("onerror"), false);
    assert.equal(stoppedText.includes("<img"), false);
    const callsBeforeStoppedReplay = (await readCalls()).length;
    const stoppedReplay = await finishPatreon("patreon-ok", stopped.state);
    const stoppedReplayText = await stoppedReplay.text();
    assert.equal(stoppedReplay.status, 400);
    assert.match(stoppedReplayText, /already used/);
    assert.equal((await readCalls()).length, callsBeforeStoppedReplay);

    const missingCode = await startPatreon();
    const missingCodeResponse = await fetch(`${base}/api/oauth/patreon/callback?state=${encodeURIComponent(missingCode.state)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200);
    assert.match(missingCodeText, /No Patreon code received/);
    const missingCodeReplay = await finishPatreon("patreon-ok", missingCode.state);
    const missingCodeReplayText = await missingCodeReplay.text();
    assert.equal(missingCodeReplay.status, 400);
    assert.match(missingCodeReplayText, /already used/);
    assert.equal((await readCalls()).length, callsBeforeStoppedReplay);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishPatreon("patreon-ok", readStart.state);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);
    assert.equal(decryptCredential((await storedPatreonAccount()).credential), ACCESS_TOKEN);

    const loggedOutStart = await startPatreon();
    const loggedOut = await finishPatreon("patreon-ok", loggedOutStart.state, hostileHeaders);
    const loggedOutText = await loggedOut.text();
    assert.equal(loggedOut.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const wrongOwnerStart = await startPatreon();
    const wrongOwner = await finishPatreon("patreon-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const missingOwnerStart = await startPatreon();
    const missingDocument = await readDocument();
    const missingRecord = (missingDocument.shared?.oauthStates || []).find(item => item.state === missingOwnerStart.state && item.provider === "patreon");
    assert.ok(missingRecord?.ownerUserId);
    delete missingRecord.ownerUserId;
    delete missingRecord.userId;
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(missingDocument));
    const missingOwner = await finishPatreon("patreon-ok", missingOwnerStart.state);
    const missingOwnerText = await missingOwner.text();
    assert.equal(missingOwner.status, 400);
    assert.match(missingOwnerText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const signedMisuse = signedOAuthState({
      provider: "patreon",
      platform: "patreon",
      nonce: "forged-nonce",
      ownerUserId: ownerId,
      userId: ownerId,
      requestedScopes: PATREON_SCOPES.split(" "),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    });
    const signedCallback = await finishPatreon("patreon-ok", signedMisuse);
    const signedText = await signedCallback.text();
    assert.equal(signedCallback.status, 400);
    assert.match(signedText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    for (const [code, pattern] of [
      ["patreon-null", /wasn(?:'|&#39;)t connected/],
      ["patreon-html", /wasn(?:'|&#39;)t connected/],
      ["patreon-no-token", /wasn(?:'|&#39;)t connected/],
      ["patreon-bad-expiry", /wasn(?:'|&#39;)t connected/],
      ["patreon-zero-expiry", /wasn(?:'|&#39;)t connected/],
      ["patreon-huge-expiry", /wasn(?:'|&#39;)t connected/],
      ["patreon-html-error", /wasn(?:'|&#39;)t connected/],
      ["patreon-no-identity", /wasn(?:'|&#39;)t connected/]
    ]) {
      const started = await startPatreon();
      const response = await finishPatreon(code, started.state);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}: ${text}`);
      assert.match(text, pattern, text);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-patreon-access-bad-expiry",
      "synthetic-patreon-access-zero",
      "synthetic-patreon-access-huge",
      "synthetic-patreon-access-no-identity"
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }
    assert.equal(decryptCredential((await storedPatreonAccount()).credential), ACCESS_TOKEN);
    assert.equal(decryptCredential((await storedPatreonAccount()).refreshCredential), REFRESH_TOKEN);

    const soonStart = await startPatreon();
    const soonCallback = await finishPatreon("patreon-soon", soonStart.state);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Patreon connected/);
    const soonAccount = await storedPatreonAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(Date.parse(soonAccount.tokenExpiresAt) > Date.now());
    assert.ok(daysUntil(soonAccount.tokenExpiresAt) < 1);

    await writeFile(mockMode, "keep-refresh\n");
    const kept = await fetch(`${base}/api/patreon/readiness`, { headers: authHeaders });
    const keptBody = await kept.json();
    assert.equal(kept.status, 200, JSON.stringify(keptBody));
    assert.equal(keptBody.connected, true, JSON.stringify(keptBody));
    const keepCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(keepCalls.length, 1);
    assert.equal(keepCalls[0].refreshToken, SOON_REFRESH);
    const keptAccount = await storedPatreonAccount();
    assert.equal(decryptCredential(keptAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(keptAccount.refreshCredential), SOON_REFRESH);
    assert.equal(keptAccount.status, "connected");
    assert.equal(keptAccount.needsReconnect, undefined);

    await writeFile(mockMode, "ok\n");
    const soonAgain = await startPatreon();
    assert.equal((await finishPatreon("patreon-soon", soonAgain.state)).status, 200);
    const rotated = await fetch(`${base}/api/patreon/readiness`, { headers: authHeaders });
    const rotatedBody = await rotated.json();
    assert.equal(rotated.status, 200, JSON.stringify(rotatedBody));
    assert.equal(rotatedBody.connected, true);
    const rotatedAccount = await storedPatreonAccount();
    assert.equal(decryptCredential(rotatedAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(rotatedAccount.refreshCredential), REFRESHED_REFRESH);
    assert.equal(rotatedAccount.needsReconnect, undefined);
    assert.ok(daysUntil(rotatedAccount.tokenExpiresAt) < 1, rotatedAccount.tokenExpiresAt);

    await writeFile(mockMode, "fail\n");
    const stableBeforeFailure = decryptCredential(rotatedAccount.credential);
    const refreshBeforeFailure = decryptCredential(rotatedAccount.refreshCredential);
    const failed = await fetch(`${base}/api/patreon/readiness`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.match(failedBody.account?.lastTokenError || "", /Patreon refresh rejected by synthetic provider/);
    assert.equal(failedBody.account?.connectionState?.needsReconnect, true);
    assert.equal(failedBody.connected, false);
    assert.equal(child.exitCode, null);
    const failedAccount = await storedPatreonAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableBeforeFailure);
    assert.equal(decryptCredential(failedAccount.refreshCredential), refreshBeforeFailure);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || "", /Patreon refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");

    await writeFile(mockMode, "malformed\n");
    const malformedRefresh = await fetch(`${base}/api/patreon/readiness`, { headers: authHeaders });
    const malformedBody = await malformedRefresh.json();
    assert.equal(malformedRefresh.status, 200, JSON.stringify(malformedBody));
    assert.match(malformedBody.account?.lastTokenError || "", /unusable response/);
    assert.equal(child.exitCode, null);
    const malformedAccount = await storedPatreonAccount();
    assert.equal(decryptCredential(malformedAccount.credential), stableBeforeFailure);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), refreshBeforeFailure);
    assert.equal(malformedAccount.needsReconnect, true);

    const disconnect = await fetch(`${base}/api/accounts/patreon`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ disconnect: true })
    });
    const disconnectBody = await disconnect.json();
    assert.equal(disconnect.status, 200, JSON.stringify(disconnectBody));
    const disconnected = await storedPatreonAccount();
    assert.equal(disconnected.credential, undefined);
    assert.equal(disconnected.refreshCredential, undefined);
    assert.equal(disconnected.status, "not connected");

    const health = await fetch(`${base}/health`);
    assert.equal(health.ok, true);
    assert.equal((await readCalls()).some(call => call.blocked), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a Patreon-specific public URL wins over PUBLIC_APP_URL and the request host", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "patreon-oauth-url-"));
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
      PATREON_PUBLIC_APP_URL: "https://patreon-dashboard.example.test",
      PUBLIC_APP_URL: "https://public.example.test",
      PATREON_CLIENT_ID: "patreon-oauth-test-client-id",
      PATREON_CLIENT_SECRET: "patreon-oauth-test-client-secret",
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
    const status = await fetch(`${base}/api/patreon/readiness`, {
      headers: { "x-forwarded-host": "attacker.example", "x-forwarded-proto": "https", host: "attacker.example" }
    });
    const body = await status.json();
    assert.equal(status.status, 200);
    assert.equal(body.redirectUri, PATREON_PUBLIC_CALLBACK);
    assert.equal(JSON.stringify(body).includes("public.example.test"), false);
    assert.equal(JSON.stringify(body).includes("attacker.example"), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
