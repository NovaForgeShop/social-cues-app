// X OAuth checks. Runs the real Social Cues server with a fake X API.
// Does not call X or any other outside service.
// Run from the repository root: node --test x-oauth.contract.test.mjs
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
const CANONICAL_X_CALLBACK = "https://socialcuesapp.com/api/oauth/x/callback";
const X_PUBLIC_CALLBACK = "https://x-dashboard.example.test/api/oauth/x/callback";
const ENCRYPTION_KEY = "x-oauth-test-encryption-key";
const SESSION_SECRET = "x-oauth-test-session-secret";
const ACCESS_TOKEN = "synthetic-x-access-ok";
const REFRESH_TOKEN = "synthetic-x-refresh-ok";
const WRITE_TOKEN = "synthetic-x-access-write";
const SOON_TOKEN = "synthetic-x-access-soon";
const SOON_REFRESH = "synthetic-x-refresh-soon";
const REFRESHED_TOKEN = "synthetic-x-access-refreshed";
const REFRESHED_REFRESH = "synthetic-x-refresh-refreshed";
const PROFILE_ID = "441122334455";
const READ_SCOPES = "tweet.read users.read offline.access";
const WRITE_SCOPES = "tweet.read tweet.write users.read offline.access";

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

function xAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "x" && value.oauthProvider === "x") found.push(value);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "X_OAUTH_MOCK_LOG", "X_OAUTH_MOCK_MODE"].includes(name)) {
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

test("X redirect URI is canonical and the callback refuses signed recovery", () => {
  const redirect = block(serverSource, "function xRedirectUri()", "function tiktokRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(xPublicAppUrl\)/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  assert.match(serverSource, /const xPublicAppUrl = \(process\.env\.X_PUBLIC_APP_URL \|\| publicAppUrl\)/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/x/callback"', 'url.pathname === "/api/oauth/tiktok/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/x/start"', 'url.pathname === "/api/oauth/x/callback"');
  assert.match(start, /opaque: true/);
  assert.match(start, /codeChallenge\(verifier\)/);
  assert.doesNotMatch(start, /code_verifier: verifier/);
  const refresh = block(serverSource, "async function refreshXAccount(", "async function refreshEtsyAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.ok(refresh.indexOf("xAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  const exchange = block(serverSource, "async function exchangeXCode(", "async function exchangeTikTokCode(");
  assert.match(exchange, /code_verifier: verifier/);
  assert.match(exchange, /X token exchange returned no access token/);
  assert.match(exchange, /X token exchange returned an unusable expiry/);
  assert.match(exchange, /xGrantedScopes\(token\.scope, requestedScopes\)/);
});

test("X callback, PKCE, refresh, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "x-oauth-"));
  const mockLog = path.join(dataDir, "x-mock.ndjson");
  const mockMode = path.join(dataDir, "x-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "ok\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.X_OAUTH_MOCK_LOG || "";
const modePath = process.env.X_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function profileFor(token) {
  return jsonResponse({
    data: { id: "${PROFILE_ID}", name: "Social Cues", username: "socialcues", verified: false }
  });
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "api.x.com") {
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
      codeVerifier: body.get("code_verifier") || "",
      refreshToken: body.get("refresh_token") || "",
      accessToken: String(init.headers?.Authorization || init.headers?.authorization || "").replace(/^Bearer\\s+/i, "")
    });
    if (pathName === "/2/oauth2/token") {
      const mode = (await readFile(modePath, "utf8").catch(() => "ok")).trim();
      if (body.get("grant_type") === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "invalid_request", error_description: "X refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (body.get("refresh_token") !== "${SOON_REFRESH}" && body.get("refresh_token") !== "${REFRESHED_REFRESH}") {
          return jsonResponse({ error: "invalid_grant", error_description: "unexpected synthetic refresh token" }, 400);
        }
        if (mode === "keep-refresh") {
          return jsonResponse({
            token_type: "bearer",
            expires_in: 600,
            access_token: "${REFRESHED_TOKEN}",
            scope: "${READ_SCOPES}"
          });
        }
        return jsonResponse({
          token_type: "bearer",
          expires_in: "600",
          access_token: "${REFRESHED_TOKEN}",
          refresh_token: "${REFRESHED_REFRESH}",
          scope: "${READ_SCOPES}"
        });
      }
      const code = body.get("code") || "";
      if (!body.get("code_verifier")) return jsonResponse({ error: "invalid_request", error_description: "missing verifier" }, 400);
      if (code === "x-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "x-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "x-no-token") return jsonResponse({ token_type: "bearer", expires_in: 7200 });
      if (code === "x-bad-expiry") return jsonResponse({ access_token: "synthetic-x-access-bad-expiry", refresh_token: "synthetic-x-refresh-bad-expiry", expires_in: "nope" });
      if (code === "x-zero-expiry") return jsonResponse({ access_token: "synthetic-x-access-zero", refresh_token: "synthetic-x-refresh-zero", expires_in: 0 });
      if (code === "x-huge-expiry") return jsonResponse({ access_token: "synthetic-x-access-huge", refresh_token: "synthetic-x-refresh-huge", expires_in: 7200000 });
      if (code === "x-html-error") return jsonResponse({ error: "invalid_request", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "x-no-user") return jsonResponse({ access_token: "synthetic-x-access-no-user", refresh_token: "synthetic-x-refresh-no-user", expires_in: 7200, scope: "${READ_SCOPES}" });
      if (code === "x-soon") {
        return jsonResponse({
          token_type: "bearer",
          expires_in: 600,
          access_token: "${SOON_TOKEN}",
          refresh_token: "${SOON_REFRESH}",
          scope: "${READ_SCOPES}"
        });
      }
      if (code === "x-write") {
        return jsonResponse({
          token_type: "bearer",
          expires_in: 7200,
          access_token: "${WRITE_TOKEN}",
          scope: ""
        });
      }
      if (code === "x-ok") {
        return jsonResponse({
          token_type: "bearer",
          expires_in: "7200",
          access_token: "${ACCESS_TOKEN}",
          refresh_token: "${REFRESH_TOKEN}",
          scope: "${READ_SCOPES}"
        });
      }
      return jsonResponse({ error: "invalid_request", error_description: "unknown synthetic code" }, 400);
    }
    if (pathName === "/2/users/me") {
      const token = String(init.headers?.Authorization || init.headers?.authorization || "").replace(/^Bearer\\s+/i, "");
      if (token === "synthetic-x-access-no-user") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (!token) return jsonResponse({ errors: [{ message: "missing token" }] }, 401);
      return profileFor(token);
    }
    if (pathName === "/2/tweets") return jsonResponse({ data: {} });
    return jsonResponse({ errors: [{ message: "unexpected X path" }] }, 404);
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
      X_CLIENT_ID: "x-oauth-test-client-id",
      X_CLIENT_SECRET: "x-oauth-test-client-secret",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      X_OAUTH_MOCK_LOG: mockLog,
      X_OAUTH_MOCK_MODE: mockMode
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

  async function storedXAccount() {
    const accounts = xAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "X account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const status = await fetch(`${base}/api/oauth/x/status`, { headers: hostileHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.redirectUri, CANONICAL_X_CALLBACK);
    assert.equal(statusBody.browserStateFix?.callbackUrl, CANONICAL_X_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes("attacker.example"), false);
    assert.equal(JSON.stringify(statusBody).includes("127.0.0.1:9"), false);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/x/callback?code=x-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /<h1>X OAuth state rejected<\/h1><p>OAuth state was not issued by this backend or was already used\.<\/p>/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const providerError = await fetch(`${base}/api/oauth/x/callback?error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}`, {
      headers: hostileHeaders
    });
    const providerErrorText = await providerError.text();
    assert.equal(providerError.status, 200);
    assert.match(providerErrorText, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(providerErrorText.includes("<img"), false);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "X Owner",
        email: `barton.cory.m+x-oauth-${Date.now()}@gmail.com`,
        password: "x-oauth-password-2026",
        workspaceName: "X OAuth Workspace"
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
        name: "X Other",
        email: `barton.cory.m+x-oauth-other-${Date.now()}@gmail.com`,
        password: "x-oauth-password-2026",
        workspaceName: "X Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startX(mode = "") {
      const start = await fetch(`${base}/api/oauth/x/start${mode}`, { redirect: "manual", headers: authHeaders });
      assert.equal(start.status, 302, await start.text());
      const location = new URL(start.headers.get("location"));
      assert.equal(location.hostname, "x.com");
      assert.equal(location.pathname, "/i/oauth2/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_X_CALLBACK);
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      assert.equal(location.searchParams.has("code_verifier"), false);
      assert.equal(location.href.includes("attacker.example"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.ok(state.length > 10 && state.length <= 500);
      assert.equal(state.includes("codeVerifier"), false);
      const document = await readDocument();
      const record = (document.shared?.oauthStates || []).find(item => item.state === state && item.provider === "x");
      assert.ok(record?.codeVerifier, "PKCE verifier was not stored with the server-side state");
      assert.equal(state.includes(record.codeVerifier), false);
      assert.equal(record.ownerUserId, ownerId);
      const challenge = crypto.createHash("sha256").update(record.codeVerifier).digest("base64url");
      assert.equal(location.searchParams.get("code_challenge"), challenge);
      return { state, location, record };
    }

    async function finishX(code, state, headers = authHeaders) {
      return fetch(`${base}/api/oauth/x/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
        headers
      });
    }

    const readStart = await startX();
    assert.equal(readStart.location.searchParams.get("scope"), READ_SCOPES);
    assert.equal(readStart.record.oauthMode, "read");
    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishX("x-ok", readStart.state);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200);
    assert.match(okText, /X connected/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(REFRESH_TOKEN), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /2/oauth2/token",
      "GET /2/users/me"
    ]);
    assert.equal(okCalls[0].grantType, "authorization_code");
    assert.equal(okCalls[0].redirectUri, CANONICAL_X_CALLBACK);
    assert.equal(okCalls[0].codeVerifier, readStart.record.codeVerifier);
    assert.equal(okCalls[0].code, "x-ok");
    const stored = await storedXAccount();
    assert.equal(stored.providerAccountId, PROFILE_ID);
    assert.equal(stored.handle, "@socialcues");
    assert.equal(stored.status, "connected");
    assert.equal(stored.credential?.alg, "aes-256-gcm");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(hoursUntil(stored.tokenExpiresAt) > 1.9 && hoursUntil(stored.tokenExpiresAt) < 2.1, stored.tokenExpiresAt);
    assert.deepEqual(stored.scopes, READ_SCOPES.split(" "));
    assert.equal(JSON.stringify(await readDocument()).includes(ACCESS_TOKEN), false);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishX("x-ok", readStart.state);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /OAuth state was already used\. Start the connection again\./);
    assert.equal((await readCalls()).length, callCountAfterOk);
    assert.equal(decryptCredential((await storedXAccount()).credential), ACCESS_TOKEN);

    const loggedOutStart = await startX();
    const loggedOut = await finishX("x-ok", loggedOutStart.state, hostileHeaders);
    const loggedOutText = await loggedOut.text();
    assert.equal(loggedOut.status, 400);
    assert.match(loggedOutText, /Sign in to the same Social Cues account/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const wrongOwnerStart = await startX();
    const wrongOwner = await finishX("x-ok", wrongOwnerStart.state, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /different signed-in Social Cues user/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const signedMisuse = signedOAuthState({
      provider: "x",
      platform: "x",
      nonce: "forged-nonce",
      ownerUserId: ownerId,
      userId: ownerId,
      codeVerifier: "leaked-verifier-should-not-be-sent",
      requestedScopes: WRITE_SCOPES.split(" "),
      oauthMode: "write",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    });
    const signedCallback = await finishX("x-ok", signedMisuse);
    const signedText = await signedCallback.text();
    assert.equal(signedCallback.status, 400);
    assert.match(signedText, /OAuth state was not issued by this backend or was already used/);
    assert.equal(JSON.stringify(await readCalls()).includes("leaked-verifier-should-not-be-sent"), false);

    for (const [code, pattern] of [
      ["x-null", /unusable response/],
      ["x-html", /X token exchange/],
      ["x-no-token", /returned no access token/],
      ["x-bad-expiry", /unusable expiry/],
      ["x-zero-expiry", /unusable expiry/],
      ["x-huge-expiry", /unusable expiry/],
      ["x-html-error", /&lt;img src=x onerror=alert\(1\)&gt;/],
      ["x-no-user", /did not return a provider account id/]
    ]) {
      const started = await startX();
      const response = await finishX(code, started.state);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}: ${text}`);
      assert.match(text, pattern, text);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of ["synthetic-x-access-bad-expiry", "synthetic-x-access-zero", "synthetic-x-access-huge", "synthetic-x-access-no-user"]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }
    assert.equal(decryptCredential((await storedXAccount()).credential), ACCESS_TOKEN);

    const writeStart = await startX("?mode=write");
    assert.equal(writeStart.location.searchParams.get("scope"), WRITE_SCOPES);
    assert.equal(writeStart.record.oauthMode, "write");
    assert.deepEqual(writeStart.record.requestedScopes, WRITE_SCOPES.split(" "));
    const scopeUpgrade = await startX("?scope=tweet.write");
    assert.equal(scopeUpgrade.location.searchParams.get("scope"), WRITE_SCOPES);
    const writeCallback = await finishX("x-write", writeStart.state);
    const writeText = await writeCallback.text();
    assert.equal(writeCallback.status, 200);
    assert.match(writeText, /X connected/);
    const writeAccount = await storedXAccount();
    assert.equal(decryptCredential(writeAccount.credential), WRITE_TOKEN);
    assert.equal(decryptCredential(writeAccount.refreshCredential), REFRESH_TOKEN);
    assert.deepEqual(writeAccount.scopes, WRITE_SCOPES.split(" "));

    const soonStart = await startX();
    const soonCallback = await finishX("x-soon", soonStart.state);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /X connected/);
    const soonAccount = await storedXAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.ok(Date.parse(soonAccount.tokenExpiresAt) > Date.now());
    assert.ok(hoursUntil(soonAccount.tokenExpiresAt) < 0.2);

    await writeFile(mockMode, "keep-refresh\n");
    const kept = await fetch(`${base}/api/x/account`, { headers: authHeaders });
    const keptBody = await kept.json();
    assert.equal(kept.status, 200, JSON.stringify(keptBody));
    assert.equal(keptBody.refreshed, true, JSON.stringify(keptBody));
    const keepCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(keepCalls.length, 1);
    assert.equal(keepCalls[0].refreshToken, SOON_REFRESH);
    assert.equal(keepCalls[0].codeVerifier, "");
    const keptAccount = await storedXAccount();
    assert.equal(decryptCredential(keptAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(keptAccount.refreshCredential), SOON_REFRESH);
    assert.equal(keptAccount.status, "connected");
    assert.equal(keptAccount.needsReconnect, undefined);

    await writeFile(mockMode, "ok\n");
    const soonAgain = await startX();
    assert.equal((await finishX("x-soon", soonAgain.state)).status, 200);
    const rotated = await fetch(`${base}/api/x/account`, { headers: authHeaders });
    const rotatedBody = await rotated.json();
    assert.equal(rotated.status, 200, JSON.stringify(rotatedBody));
    assert.equal(rotatedBody.refreshed, true);
    const rotatedAccount = await storedXAccount();
    assert.equal(decryptCredential(rotatedAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(rotatedAccount.refreshCredential), REFRESHED_REFRESH);
    assert.equal(rotatedAccount.needsReconnect, undefined);
    assert.ok(hoursUntil(rotatedAccount.tokenExpiresAt) > 0.1 && hoursUntil(rotatedAccount.tokenExpiresAt) < 0.2, rotatedAccount.tokenExpiresAt);

    await writeFile(mockMode, "fail\n");
    const stableBeforeFailure = decryptCredential(rotatedAccount.credential);
    const refreshBeforeFailure = decryptCredential(rotatedAccount.refreshCredential);
    const failed = await fetch(`${base}/api/x/account`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.match(failedBody.refreshError || "", /X refresh rejected by synthetic provider/);
    assert.equal(failedBody.connectionState?.needsReconnect, true);
    assert.equal(failedBody.connectionState?.connected, false);
    assert.equal(child.exitCode, null);
    const failedAccount = await storedXAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableBeforeFailure);
    assert.equal(decryptCredential(failedAccount.refreshCredential), refreshBeforeFailure);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || "", /X refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");
    const health = await fetch(`${base}/health`);
    assert.equal(health.ok, true);
    assert.equal((await readCalls()).some(call => call.blocked), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("an X-specific public URL wins over PUBLIC_APP_URL and the request host", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "x-oauth-url-"));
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
      X_PUBLIC_APP_URL: "https://x-dashboard.example.test",
      PUBLIC_APP_URL: "https://public.example.test",
      X_CLIENT_ID: "x-oauth-test-client-id",
      X_CLIENT_SECRET: "x-oauth-test-client-secret",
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
    const status = await fetch(`${base}/api/oauth/x/status`, {
      headers: { "x-forwarded-host": "attacker.example", "x-forwarded-proto": "https", host: "attacker.example" }
    });
    const body = await status.json();
    assert.equal(status.status, 200);
    assert.equal(body.redirectUri, X_PUBLIC_CALLBACK);
    assert.equal(JSON.stringify(body).includes("public.example.test"), false);
    assert.equal(JSON.stringify(body).includes("attacker.example"), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
