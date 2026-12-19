// Threads OAuth checks. Runs the real Social Cues server with a fake Threads API.
// Does not call Threads, Meta, or any other outside service.
// Run from the repository root: node --test threads-oauth.contract.test.mjs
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
const CANONICAL_THREADS_CALLBACK = "https://socialcuesapp.com/api/oauth/threads/callback";
const THREADS_PUBLIC_CALLBACK = "https://threads-dashboard.example.test/api/oauth/threads/callback";
const ENCRYPTION_KEY = "threads-oauth-test-encryption-key";
const LONG_TOKEN = "synthetic-threads-long-ok";
const SOON_TOKEN = "synthetic-threads-long-soon";
const REFRESHED_TOKEN = "synthetic-threads-refreshed-token";
const SHORT_ORPHAN = "synthetic-threads-short-orphan";
const PROFILE_ID = "17841400000000001";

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

function threadsAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "threads" && value.oauthProvider === "threads") found.push(value);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "THREADS_OAUTH_MOCK_LOG", "THREADS_OAUTH_MOCK_MODE"].includes(name)) {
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

test("Threads redirect URI uses the configured site address, never the request host", () => {
  const redirect = block(serverSource, "function threadsRedirectUri()", "function xRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(threadsPublicAppUrl\)/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl|publicAppUrl\}/);
  assert.match(serverSource, /const threadsPublicAppUrl = \(process\.env\.THREADS_PUBLIC_APP_URL \|\| publicAppUrl\)/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/threads/callback"', 'url.pathname === "/api/oauth/x/start"');
  assert.match(callback, /consumeOAuthState\(sharedModel, "threads", state, \{/);
  assert.match(callback, /allowSignedRecovery: !localWorkspacePersistence/);
  assert.match(callback, /requireSessionOwner: Boolean\(localWorkspacePersistence\)/);
  assert.match(callback, /if \(!localWorkspacePersistence\) await saveModel\(sharedModel\)/);
  const graph = block(serverSource, "function threadsGraphBase(", "function threadsApiErrorMessage(");
  assert.match(graph, /pathname === "\/access_token"/);
  assert.match(graph, /pathname === "\/refresh_access_token"/);
  assert.match(graph, /return "https:\/\/graph\.threads\.net"/);
  const refresh = block(serverSource, "async function refreshThreadsAccount(", "function refreshTokenForYouTubeAccount(");
  assert.ok(refresh.indexOf("threadsExpiryFromSeconds") < refresh.indexOf("account.credential = stored"));
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.match(refresh, /grant_type: "th_refresh_token"/);
  const exchange = block(serverSource, "async function exchangeThreadsCode(", "function upsertConnectedAccount(");
  assert.match(exchange, /grant_type: "th_exchange_token"/);
  assert.match(exchange, /Threads long-lived token exchange returned no access token/);
  assert.match(exchange, /scopes: \[\.\.\.new Set\(\["threads_basic", \.\.\.returnedScopes\]\)\]/);
  const scopes = block(serverSource, "const threadsScopes = [", "const xScopes = envScopeList(");
  for (const scope of ["threads_basic", "threads_content_publish", "threads_manage_insights", "threads_manage_replies", "threads_read_replies", "threads_keyword_search"]) {
    assert.match(scopes, new RegExp(`"${scope}"`));
  }
  for (const scope of ["threads_manage_mentions", "threads_profile_discovery", "threads_location_tagging", "threads_share_to_instagram"]) {
    assert.doesNotMatch(scopes, new RegExp(`"${scope}"`));
  }
});

test("Threads callback, long-lived exchange, refresh, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "threads-oauth-"));
  const mockLog = path.join(dataDir, "threads-mock.ndjson");
  const mockMode = path.join(dataDir, "threads-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "ok\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.THREADS_OAUTH_MOCK_LOG || "";
const modePath = process.env.THREADS_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const soonSeconds = 10 * 24 * 60 * 60;
const longSeconds = 5184000;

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
    if (target.hostname !== "graph.threads.net") {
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
      accessToken
    });
    if (pathName.includes("/v1.0/access_token") || pathName.includes("/v1.0/refresh_access_token")) {
      return jsonResponse({ error_message: "Threads token endpoint must not include a version" }, 404);
    }
    if (pathName === "/oauth/access_token") {
      const code = body.get("code") || "";
      if (code === "threads-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "threads-no-short") return jsonResponse({});
      if (code === "threads-no-long") return jsonResponse({ access_token: "${SHORT_ORPHAN}", user_id: "${PROFILE_ID}" });
      if (code === "threads-html-error") return jsonResponse({ access_token: "synthetic-threads-short-html", user_id: "${PROFILE_ID}" });
      if (code === "threads-soon") return jsonResponse({ access_token: "synthetic-threads-short-soon", user_id: "${PROFILE_ID}" });
      if (code === "threads-ok") return jsonResponse({ access_token: "synthetic-threads-short-ok", user_id: "${PROFILE_ID}" });
      return jsonResponse({ error_message: "unknown synthetic code" }, 400);
    }
    if (pathName === "/access_token") {
      if (accessToken === "${SHORT_ORPHAN}") return jsonResponse({});
      if (accessToken === "synthetic-threads-short-html") {
        return jsonResponse({ error_message: "<img src=x onerror=alert(1)>" }, 400);
      }
      if (accessToken === "synthetic-threads-short-soon") {
        return jsonResponse({
          access_token: "${SOON_TOKEN}",
          token_type: "bearer",
          expires_in: soonSeconds,
          scope: "threads_content_publish,threads_manage_replies"
        });
      }
      if (accessToken === "synthetic-threads-short-ok") {
        return jsonResponse({
          access_token: "${LONG_TOKEN}",
          token_type: "bearer",
          expires_in: longSeconds,
          scope: "threads_content_publish threads_manage_insights"
        });
      }
      return jsonResponse({ error: { message: "unexpected short token" } }, 400);
    }
    if (pathName === "/refresh_access_token") {
      const mode = await readFile(modePath, "utf8").catch(() => "ok");
      if (mode.trim() === "fail") return jsonResponse({ error: { message: "Threads refresh rejected by synthetic provider" } }, 400);
      if (accessToken === "${SOON_TOKEN}") {
        return jsonResponse({ access_token: "${REFRESHED_TOKEN}", token_type: "bearer", expires_in: soonSeconds });
      }
      return jsonResponse({ error: { message: "unexpected refresh token" } }, 400);
    }
    if (pathName.endsWith("/me")) {
      return jsonResponse({ id: "${PROFILE_ID}", username: "socialcues", name: "Social Cues" });
    }
    return jsonResponse({ error_message: "unexpected Threads path" }, 404);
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
      THREADS_APP_ID: "threads-oauth-test-app-id",
      THREADS_APP_SECRET: "threads-oauth-test-app-secret",
      AUTH_SESSION_SECRET: "threads-oauth-test-session-secret",
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      THREADS_OAUTH_MOCK_LOG: mockLog,
      THREADS_OAUTH_MOCK_MODE: mockMode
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

  async function storedThreadsAccount() {
    const accounts = threadsAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Threads account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const status = await fetch(`${base}/api/oauth/threads/status`, { headers: hostileHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.redirectUri, CANONICAL_THREADS_CALLBACK);
    assert.deepEqual(statusBody.validOAuthRedirectUris, [CANONICAL_THREADS_CALLBACK]);
    assert.equal(statusBody.blockedRedirectFix?.exactValue, CANONICAL_THREADS_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes("attacker.example"), false);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/threads/callback?code=threads-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /<h1>Threads OAuth state rejected<\/h1><p>OAuth state was not issued by this backend or was already used\.<\/p>/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const providerError = await fetch(`${base}/api/oauth/threads/callback?error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}`, {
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
        name: "Threads Owner",
        email: `barton.cory.m+threads-oauth-${Date.now()}@gmail.com`,
        password: "threads-oauth-password-2026",
        workspaceName: "Threads OAuth Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const token = signupBody.session?.token || "";
    assert.ok(token);
    const authHeaders = { ...hostileHeaders, Authorization: `Bearer ${token}` };

    async function startThreads() {
      const start = await fetch(`${base}/api/oauth/threads/start`, { redirect: "manual", headers: authHeaders });
      assert.equal(start.status, 302, await start.text());
      const location = new URL(start.headers.get("location"));
      assert.equal(location.hostname, "threads.net");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_THREADS_CALLBACK);
      assert.equal(location.searchParams.get("scope"), "threads_basic,threads_content_publish,threads_manage_insights,threads_manage_replies,threads_read_replies,threads_keyword_search");
      assert.equal(location.href.includes("attacker.example"), false);
      const state = location.searchParams.get("state");
      assert.ok(state);
      return state;
    }

    async function finishThreads(code, state) {
      return fetch(`${base}/api/oauth/threads/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
        headers: authHeaders
      });
    }

    const nullState = await startThreads();
    const nullCallback = await finishThreads("threads-null", nullState);
    const nullText = await nullCallback.text();
    assert.equal(nullCallback.status, 200);
    assert.match(nullText, /Threads authorization-code exchange returned no access token/);
    assert.equal(nullText.includes("synthetic-threads"), false);
    assert.equal(child.exitCode, null);

    const orphanState = await startThreads();
    const orphanCallback = await finishThreads("threads-no-long", orphanState);
    const orphanText = await orphanCallback.text();
    assert.equal(orphanCallback.status, 200);
    assert.match(orphanText, /Threads long-lived token exchange returned no access token/);
    assert.equal(JSON.stringify(await readDocument()).includes(SHORT_ORPHAN), false);
    assert.equal(child.exitCode, null);

    const htmlState = await startThreads();
    const htmlCallback = await finishThreads("threads-html-error", htmlState);
    const htmlText = await htmlCallback.text();
    assert.match(htmlText, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(htmlText.includes("<img"), false);

    const okState = await startThreads();
    const beforeOk = (await readCalls()).length;
    const okCallback = await finishThreads("threads-ok", okState);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200);
    assert.match(okText, /Threads connected/);
    assert.equal(okText.includes(LONG_TOKEN), false);
    assert.equal(okText.includes("synthetic-threads-short-ok"), false);
    const okCalls = (await readCalls()).slice(beforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /oauth/access_token",
      "GET /access_token",
      "GET /v1.0/me"
    ]);
    assert.equal(okCalls[0].redirectUri, CANONICAL_THREADS_CALLBACK);
    assert.equal(okCalls[0].grantType, "authorization_code");
    assert.equal(okCalls[1].grantType, "th_exchange_token");
    assert.equal(okCalls[1].accessToken, "synthetic-threads-short-ok");
    const stored = await storedThreadsAccount();
    assert.equal(stored.providerAccountId, PROFILE_ID);
    assert.equal(stored.handle, "@socialcues");
    assert.equal(stored.status, "connected");
    assert.equal(stored.credential?.alg, "aes-256-gcm");
    assert.equal(decryptCredential(stored.credential), LONG_TOKEN);
    assert.ok(daysUntil(stored.tokenExpiresAt) > 59 && daysUntil(stored.tokenExpiresAt) < 61, stored.tokenExpiresAt);
    assert.deepEqual(stored.scopes, ["threads_basic", "threads_content_publish", "threads_manage_insights"]);
    assert.equal(JSON.stringify(stored).includes("synthetic-threads-short-ok"), false);

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishThreads("threads-ok", okState);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /OAuth state was already used\. Start the connection again\./);
    assert.equal(replayText.includes("<img"), false);
    assert.equal((await readCalls()).length, callCountAfterOk);
    assert.equal(decryptCredential((await storedThreadsAccount()).credential), LONG_TOKEN);

    const accountBeforeRefresh = await fetch(`${base}/api/threads/account`, { headers: authHeaders });
    const accountBeforeBody = await accountBeforeRefresh.json();
    assert.equal(accountBeforeRefresh.status, 200, JSON.stringify(accountBeforeBody));
    assert.equal(accountBeforeBody.profile?.id, PROFILE_ID);
    assert.equal((await readCalls()).filter(call => call.path === "/refresh_access_token").length, 0);
    assert.equal(decryptCredential((await storedThreadsAccount()).credential), LONG_TOKEN);

    const soonState = await startThreads();
    const soonCallback = await finishThreads("threads-soon", soonState);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Threads connected/);
    const soonAccount = await storedThreadsAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(soonAccount.status, "connected");
    assert.ok(daysUntil(soonAccount.tokenExpiresAt) > 9 && daysUntil(soonAccount.tokenExpiresAt) < 11);
    const soonHealth = await fetch(`${base}/api/oauth/threads/status`, { headers: authHeaders });
    const soonHealthBody = await soonHealth.json();
    assert.equal(soonHealthBody.tokenHealth?.expired, false);
    assert.equal(soonHealthBody.tokenHealth?.expiresSoon, true);
    assert.ok(Date.parse(soonAccount.tokenExpiresAt) > Date.now());

    const refreshed = await fetch(`${base}/api/threads/account`, { headers: authHeaders });
    const refreshedBody = await refreshed.json();
    assert.equal(refreshed.status, 200, JSON.stringify(refreshedBody));
    const refreshCalls = (await readCalls()).filter(call => call.path === "/refresh_access_token");
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].grantType, "th_refresh_token");
    assert.equal(refreshCalls[0].accessToken, SOON_TOKEN);
    const refreshedAccount = await storedThreadsAccount();
    assert.equal(decryptCredential(refreshedAccount.credential), REFRESHED_TOKEN);
    assert.equal(refreshedAccount.status, "connected");
    assert.equal(refreshedAccount.needsReconnect, undefined);
    assert.ok(Date.parse(refreshedAccount.tokenExpiresAt) > Date.now());
    assert.ok(daysUntil(refreshedAccount.tokenExpiresAt) > 9 && daysUntil(refreshedAccount.tokenExpiresAt) < 11);

    await writeFile(mockMode, "fail\n");
    const failed = await fetch(`${base}/api/threads/account`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 409, JSON.stringify(failedBody));
    assert.match(failedBody.error, /Threads refresh rejected by synthetic provider/);
    assert.equal(child.exitCode, null);
    const failedAccount = await storedThreadsAccount();
    assert.equal(decryptCredential(failedAccount.credential), REFRESHED_TOKEN);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || "", /Threads refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");
    const afterFailure = await fetch(`${base}/api/oauth/threads/status`, { headers: authHeaders });
    const afterFailureBody = await afterFailure.json();
    assert.equal(afterFailure.status, 200);
    assert.equal(afterFailureBody.connected, false);
    assert.match(afterFailureBody.lastError || "", /Threads refresh rejected by synthetic provider/);
    const health = await fetch(`${base}/health`);
    assert.equal(health.ok, true);
    assert.equal((await readCalls()).some(call => call.blocked), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a Threads-specific public URL wins over PUBLIC_APP_URL and the request host", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "threads-oauth-url-"));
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
      THREADS_PUBLIC_APP_URL: "https://threads-dashboard.example.test",
      PUBLIC_APP_URL: "https://public.example.test",
      THREADS_APP_ID: "threads-oauth-test-app-id",
      THREADS_APP_SECRET: "threads-oauth-test-app-secret",
      AUTH_SESSION_SECRET: "threads-oauth-test-session-secret",
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const status = await fetch(`${base}/api/oauth/threads/status`, {
      headers: { "x-forwarded-host": "attacker.example", "x-forwarded-proto": "https", host: "attacker.example" }
    });
    const body = await status.json();
    assert.equal(status.status, 200);
    assert.equal(body.redirectUri, THREADS_PUBLIC_CALLBACK);
    assert.equal(JSON.stringify(body).includes("public.example.test"), false);
    assert.equal(JSON.stringify(body).includes("attacker.example"), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
