// Discord OAuth checks. Runs the real Social Cues server with a fake Discord API.
// Does not call Discord or any other outside service.
// Run from the repository root: node --test discord-oauth.contract.test.mjs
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
const CANONICAL_CALLBACK = "https://discord-dashboard.example.test/api/oauth/discord/callback";
const ENCRYPTION_KEY = "discord-oauth-test-encryption-key";
const SESSION_SECRET = "discord-oauth-test-session-secret";
const APP_ID = "123456789012345678";
const APP_SECRET = "discord-oauth-test-app-secret";
const ACCESS_TOKEN = "synthetic-discord-access-ok";
const REFRESH_TOKEN = "synthetic-discord-refresh-ok";
const NO_REFRESH_ACCESS = "synthetic-discord-access-no-refresh";
const SOON_TOKEN = "synthetic-discord-access-soon";
const SOON_REFRESH = "synthetic-discord-refresh-soon";
const REFRESHED_TOKEN = "synthetic-discord-access-rotated";
const ROTATED_REFRESH = "synthetic-discord-refresh-rotated";
const KEPT_ACCESS = "synthetic-discord-access-kept";
const SAVE_FAIL_TOKEN = "synthetic-discord-access-save-fail";
const USER_ID = "111111111111111111";
const GUILD_ID = "222222222222222222";
const SEVEN_DAYS = 7 * 24 * 60 * 60;
const SOON_SECONDS = 120;
const HUGE_SECONDS = 30 * 24 * 60 * 60 + 1;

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

function discordAccounts(document) {
  return walkRecords(document, value => value.platform === "discord" && value.oauthProvider === "discord" && value.providerAccountId);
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "DISCORD_OAUTH_MOCK_LOG", "DISCORD_OAUTH_MOCK_MODE", "DISCORD_OAUTH_TEST_SAVE_FAILURE"].includes(name)) {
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

test("Discord redirect URI is canonical, state is owner-bound, and the confidential grant posts the client secret", () => {
  const redirect = block(serverSource, "function discordRedirectUri()", "function mediaEditorReadiness(");
  assert.match(redirect, /configuredPublicBaseUrl\(discordPublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/discord\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  const authorize = block(serverSource, "function discordOAuthUrl(", "function discordGuildInstallUrl(");
  assert.match(authorize, /Authorization Code Grant/);
  assert.match(authorize, /form-encoded client_id and client_secret/);
  assert.doesNotMatch(authorize, /client_secret:/);
  assert.doesNotMatch(authorize, /code_challenge:|code_verifier:/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/discord/start"', 'url.pathname === "/api/oauth/discord/callback"');
  assert.match(start, /if \(!session\?\.user\) return html\(res, 401/);
  assert.match(start, /opaque: true/);
  assert.match(start, /discordOAuthSetupPage\(\)/);
  assert.match(start, /escapeHtml\(discordSecurityWarning\(\) \|\| ""\)/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const connect = block(serverSource, 'provider === "discord"', 'Unknown OAuth provider.');
  assert.match(connect, /if \(!session\?\.user\) return json\(res, 401/);
  assert.match(connect, /opaque: true/);
  assert.match(connect, /discordMissingCredentialEnv\(\)/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/discord/callback"', 'url.pathname === "/api/discord/readiness"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /if \(error \|\| !code\)/);
  assert.match(callback, /await saveModel\(sharedModel\)/);
  assert.match(callback, /oauthCancelledBody\("Discord"/);
  assert.match(callback, /oauthStateRejectedBody\("Discord"/);
  assert.match(callback, /\.\.\.\(account\.profile \|\| \{\}\)/);
  assert.equal(callback.includes("delete account.credential"), false);
  assert.equal(callback.includes("delete account.refreshCredential"), false);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"Discord\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"Discord\""));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("No Discord code received"));
  const exchange = block(serverSource, "async function exchangeDiscordCode(", "async function exchangeCanvaCode(");
  assert.match(exchange, /client_id: discordClientId/);
  assert.match(exchange, /client_secret: discordClientSecret/);
  assert.match(exchange, /grant_type: "authorization_code"/);
  assert.match(exchange, /readDiscordJson/);
  assert.match(exchange, /discordAccessTokenExpiresAt/);
  assert.match(exchange, /Discord token exchange returned no access token/);
  assert.match(exchange, /Discord token exchange returned an unusable expiry/);
  assert.match(exchange, /Discord token exchange returned an unusable response/);
  assert.match(exchange, /Discord user lookup did not return a provider account id/);
  assert.doesNotMatch(exchange, /code_verifier/);
  const refresh = block(serverSource, "async function refreshDiscordAccount(", "async function verifyXAccount(");
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.equal(refresh.includes("delete account.refreshCredential"), false);
  assert.match(refresh, /grant_type: "refresh_token"/);
  assert.match(refresh, /client_secret: discordClientSecret/);
  assert.match(refresh, /if \(storedRefresh\) account\.refreshCredential = storedRefresh/);
  assert.match(refresh, /restoreDiscordAccountSnapshot\(account, previous\)/);
  assert.match(refresh, /account\.needsReconnect = true/);
  assert.match(refresh, /account\.refreshError = message/);
  assert.match(refresh, /account\.profile = previous\.profile/);
  assert.ok(refresh.indexOf("discordAccessTokenExpiresAt") < refresh.indexOf("account.credential = storedAccess"));
  assert.match(serverSource, /discord: refreshDiscordAccount/);
  assert.match(serverSource, /supportedRefreshPlatforms = new Set\(\[[^\]]*"discord"/);
  assert.match(serverSource, /platform === "discord"\) account\.refreshError = error\.message/);
  assert.equal(serverSource.includes('"/api/oauth/discord/debug'), false);
  assert.equal(serverSource.includes('"/api/oauth/discord/diagnostic'), false);
  assert.equal(serverSource.includes('"/api/discord/debug'), false);
  assert.equal(serverSource.includes('"/api/discord/diagnostic'), false);
});

test("Discord OAuth fails closed until the client id and secret are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "discord-oauth-missing-"));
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
      DISCORD_PUBLIC_APP_URL: "https://discord-dashboard.example.test",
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
    for (const route of ["/api/oauth/discord/start", "/api/oauth/connect-url?provider=discord"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const text = await start.text();
      assert.equal(start.status, 401, `${route} ${text}`);
      assert.equal(start.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes("discord.com"), false);
      assert.equal(text.includes(APP_SECRET), false);
    }
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Discord Setup Owner",
        email: `barton.cory.m+discord-missing-${Date.now()}@gmail.com`,
        password: "discord-oauth-password-2026",
        workspaceName: "Discord Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/discord/start`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 200, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /Discord application credentials needed/);
    assert.match(setupText, /DISCORD_CLIENT_ID/);
    assert.match(setupText, /DISCORD_CLIENT_SECRET/);
    assert.match(setupText, /https:\/\/discord-dashboard\.example\.test\/api\/oauth\/discord\/callback/);
    assert.match(setupText, /identify guilds guilds\.members\.read/);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("127.0.0.1:9"), false);
    assert.equal(setupText.includes("discord.com"), false);
    assert.equal(setupText.includes("<img"), false);
    assert.equal(setupText.includes(APP_SECRET), false);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=discord`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409);
    assert.equal(connectBody.ok, false);
    assert.ok(connectBody.missingEnv.includes("DISCORD_CLIENT_ID"));
    assert.ok(connectBody.missingEnv.includes("DISCORD_CLIENT_SECRET"));
    assert.equal(connectBody.url, undefined);
    assert.equal(JSON.stringify(connectBody).includes("discord.com"), false);
    assert.equal(JSON.stringify(connectBody).includes("attacker.example"), false);
    assert.equal(JSON.stringify(connectBody).includes(APP_SECRET), false);
    assert.equal(output.text.includes("discord.com"), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Discord callback, refresh, malformed replies, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "discord-oauth-"));
  const mockLog = path.join(dataDir, "discord-mock.ndjson");
  const mockMode = path.join(dataDir, "discord-mock-mode.txt");
  const saveFailure = path.join(dataDir, "discord-save-failure.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "rotate\n");
  await writeFile(saveFailure, "0\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.DISCORD_OAUTH_MOCK_LOG || "";
const modePath = process.env.DISCORD_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const userId = "${USER_ID}";
const guildId = "${GUILD_ID}";
const appSecret = ${JSON.stringify(APP_SECRET)};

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
    scope: "identify guilds guilds.members.read",
    token_type: "Bearer"
  };
  if (refreshToken) body.refresh_token = refreshToken;
  return body;
}

function userBody() {
  return { id: userId, username: "social_cues", global_name: "Social Cues", discriminator: "0", verified: true };
}

function guildBody() {
  return [{
    id: guildId,
    name: "Launch Room",
    owner: true,
    permissions: "8",
    features: ["COMMUNITY"],
    approximate_member_count: 12,
    approximate_presence_count: 3
  }];
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "discord.com") {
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
      code: form.get("code") || "",
      clientId: form.get("client_id") || "",
      hasRefreshToken: Boolean(form.get("refresh_token")),
      authorization: headers.get("authorization") || "",
      secretInBody: bodyText.includes(appSecret),
      secretInUrl: target.href.includes(appSecret)
    });
    if (target.pathname === "/api/oauth2/token") {
      const mode = (await readFile(modePath, "utf8").catch(() => "rotate")).trim();
      const grantType = form.get("grant_type") || "";
      if (form.get("client_id") !== "${APP_ID}" || !bodyText.includes(appSecret)) {
        return jsonResponse({ error: "invalid_client", error_description: "client authentication failed" }, 401);
      }
      if (headers.get("authorization")) {
        return jsonResponse({ error: "invalid_client", error_description: "form client auth expected" }, 401);
      }
      if (grantType === "refresh_token") {
        if (mode === "fail") return jsonResponse({ error: "invalid_grant", error_description: "Discord refresh rejected by synthetic provider" }, 400);
        if (mode === "malformed") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
        if (mode === "empty") return new Response("", { status: 200, headers: { "Content-Type": "application/json" } });
        if (mode === "bad-expiry") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "${ROTATED_REFRESH}", "nope"));
        if (mode === "save-fail") return jsonResponse(tokenBody("${SAVE_FAIL_TOKEN}", "synthetic-discord-refresh-save-fail", ${SEVEN_DAYS}));
        if (mode === "keep-refresh") return jsonResponse(tokenBody("${KEPT_ACCESS}", "", ${SOON_SECONDS}));
        if (mode === "rotate") return jsonResponse(tokenBody("${REFRESHED_TOKEN}", "${ROTATED_REFRESH}", ${SOON_SECONDS}));
        return jsonResponse({ error: "invalid_request", error_description: "unexpected refresh mode" }, 400);
      }
      if (form.get("redirect_uri") !== "${CANONICAL_CALLBACK}") {
        return jsonResponse({ error: "invalid_request", error_description: "redirect mismatch" }, 400);
      }
      const code = form.get("code") || "";
      if (code === "discord-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "discord-empty") return new Response("", { status: 200 });
      if (code === "discord-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "discord-no-token") return jsonResponse({ token_type: "Bearer", scope: "identify" });
      if (code === "discord-html-error") return jsonResponse({ error: "invalid_grant", error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "discord-bad-expiry") return jsonResponse(tokenBody("synthetic-discord-access-bad-expiry", "synthetic-discord-refresh-bad", "nope"));
      if (code === "discord-zero-expiry") return jsonResponse(tokenBody("synthetic-discord-access-zero", "synthetic-discord-refresh-zero", 0));
      if (code === "discord-huge-expiry") return jsonResponse(tokenBody("synthetic-discord-access-huge", "synthetic-discord-refresh-huge", ${HUGE_SECONDS}));
      if (code === "discord-no-user") return jsonResponse(tokenBody("synthetic-discord-access-no-user", "synthetic-discord-refresh-no-user", ${SEVEN_DAYS}));
      if (code === "discord-bad-user") return jsonResponse(tokenBody("synthetic-discord-access-bad-user", "synthetic-discord-refresh-bad-user", ${SEVEN_DAYS}));
      if (code === "discord-html-guilds") return jsonResponse(tokenBody("synthetic-discord-access-html-guilds", "synthetic-discord-refresh-html-guilds", ${SEVEN_DAYS}));
      if (code === "discord-no-refresh") return jsonResponse(tokenBody("${NO_REFRESH_ACCESS}", "", ${SOON_SECONDS}));
      if (code === "discord-soon") return jsonResponse(tokenBody("${SOON_TOKEN}", "${SOON_REFRESH}", ${SOON_SECONDS}));
      if (code === "discord-ok") return jsonResponse(tokenBody("${ACCESS_TOKEN}", "${REFRESH_TOKEN}", ${SEVEN_DAYS}));
      return jsonResponse({ error: "invalid_request", error_description: "unknown synthetic code" }, 400);
    }
    if (target.pathname === "/api/v10/users/@me") {
      const mode = (await readFile(modePath, "utf8").catch(() => "rotate")).trim();
      const authorization = headers.get("authorization") || "";
      if (mode === "html-user" || authorization.includes("synthetic-discord-access-bad-user")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (authorization.includes("synthetic-discord-access-no-user")) return jsonResponse({});
      if (!authorization.startsWith("Bearer ")) return jsonResponse({ message: "401: Unauthorized", code: 0 }, 401);
      return jsonResponse(userBody());
    }
    if (target.pathname === "/api/v10/users/@me/guilds") {
      const mode = (await readFile(modePath, "utf8").catch(() => "rotate")).trim();
      const authorization = headers.get("authorization") || "";
      if (mode === "html-guilds" || authorization.includes("synthetic-discord-access-html-guilds")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (!authorization.startsWith("Bearer ")) return jsonResponse({ message: "401: Unauthorized", code: 0 }, 401);
      return jsonResponse(guildBody());
    }
    return jsonResponse({ message: "unexpected Discord path", code: 0 }, 404);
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
      DISCORD_PUBLIC_APP_URL: "https://discord-dashboard.example.test",
      DISCORD_CLIENT_ID: APP_ID,
      DISCORD_CLIENT_SECRET: APP_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      DISCORD_OAUTH_MOCK_LOG: mockLog,
      DISCORD_OAUTH_MOCK_MODE: mockMode,
      DISCORD_OAUTH_TEST_SAVE_FAILURE: saveFailure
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

  async function storedDiscordAccount() {
    const accounts = discordAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Discord account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const loggedOutStart = await fetch(`${base}/api/oauth/discord/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    const loggedOutConnect = await fetch(`${base}/api/oauth/connect-url?provider=discord`, { headers: hostileHeaders });
    assert.equal(loggedOutConnect.status, 401);
    assert.equal((await readCalls()).length, 0);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}/api/oauth/discord/callback?code=discord-ok&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /Discord wasn(?:'|&#39;)t connected/);
    assert.match(badText, /already used/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Discord Owner",
        email: `barton.cory.m+discord-oauth-${Date.now()}@gmail.com`,
        password: "discord-oauth-password-2026",
        workspaceName: "Discord OAuth Workspace"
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
        name: "Discord Other",
        email: `barton.cory.m+discord-oauth-other-${Date.now()}@gmail.com`,
        password: "discord-oauth-password-2026",
        workspaceName: "Discord Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startDiscord(route = "/api/oauth/discord/start") {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      const isConnect = route.includes("connect-url");
      const bodyText = await start.text();
      assert.equal(start.status, isConnect ? 200 : 302, bodyText);
      const location = new URL(isConnect ? JSON.parse(bodyText).url : start.headers.get("location"));
      assert.equal(location.origin, "https://discord.com");
      assert.equal(location.pathname, "/oauth2/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), APP_ID);
      assert.equal(location.searchParams.get("response_type"), "code");
      const scope = location.searchParams.get("scope") || "";
      assert.match(scope, /identify/);
      assert.match(scope, /guilds/);
      assert.match(scope, /guilds\.members\.read/);
      assert.equal(location.searchParams.has("code_challenge"), false);
      assert.equal(location.searchParams.has("code_verifier"), false);
      assert.equal(location.searchParams.has("client_secret"), false);
      assert.equal(location.href.includes(APP_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.equal(state.includes(ownerId), false);
      assert.equal(state.includes(APP_SECRET), false);
      const document = await readDocument();
      const record = walkRecords(document, value => value.provider === "discord" && value.state === state)[0];
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.redirectUri, CANONICAL_CALLBACK);
      assert.equal(record?.codeVerifier, undefined);
      return state;
    }

    async function finishDiscord(code, state, headers = authHeaders) {
      return fetch(`${base}/api/oauth/discord/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { headers });
    }

    const connectState = await startDiscord("/api/oauth/connect-url?provider=discord");
    const directState = await startDiscord();
    assert.notEqual(connectState, directState);

    const missingRefreshState = await startDiscord();
    const callsBeforeMissing = (await readCalls()).length;
    const missingRefresh = await finishDiscord("discord-no-refresh", missingRefreshState);
    assert.equal(missingRefresh.status, 200);
    assert.match(await missingRefresh.text(), /Discord connected and token stored/);
    const missingAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(missingAccount.credential), NO_REFRESH_ACCESS);
    assert.equal(missingAccount.refreshCredential, undefined);
    const missingStatus = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    const missingStatusBody = await missingStatus.json();
    assert.equal(missingStatus.status, 200, JSON.stringify(missingStatusBody));
    assert.equal(missingStatusBody.connectionState, "needs-reconnect");
    assert.match(missingStatusBody.refreshError || "", /refresh token is missing/);
    const missingAfter = await storedDiscordAccount();
    assert.equal(decryptCredential(missingAfter.credential), NO_REFRESH_ACCESS);
    assert.equal(missingAfter.refreshCredential, undefined);
    assert.equal(missingAfter.needsReconnect, true);
    assert.match(missingAfter.refreshError || missingAfter.lastTokenError || "", /refresh token is missing/);
    assert.equal((await readCalls()).slice(callsBeforeMissing).some(call => call.grantType === "refresh_token"), false);

    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishDiscord("discord-ok", directState);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /Discord connected and token stored/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(APP_SECRET), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.path}`), [
      "POST /api/oauth2/token",
      "GET /api/v10/users/@me",
      "GET /api/v10/users/@me/guilds"
    ]);
    assert.equal(okCalls[0].redirectUri, CANONICAL_CALLBACK);
    assert.equal(okCalls[0].code, "discord-ok");
    assert.equal(okCalls[0].clientId, APP_ID);
    assert.equal(okCalls[0].secretInBody, true);
    assert.equal(okCalls[0].secretInUrl, false);
    assert.equal(okCalls[0].authorization, "");
    const stored = await storedDiscordAccount();
    assert.equal(stored.providerAccountId, USER_ID);
    assert.equal(stored.handle, "@social_cues");
    assert.equal(stored.status, "connected");
    assert.equal(stored.profile?.guilds?.[0]?.id, GUILD_ID);
    assert.equal(stored.profile?.guilds?.[0]?.name, "Launch Room");
    assert.equal(stored.profile?.user?.id, USER_ID);
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.ok(secondsUntil(stored.tokenExpiresAt) > SEVEN_DAYS - 120 && secondsUntil(stored.tokenExpiresAt) < SEVEN_DAYS + 30, stored.tokenExpiresAt);
    const status = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.redirectUri, CANONICAL_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes(APP_SECRET), false);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(statusBody).includes(REFRESH_TOKEN), false);
    const userRead = await fetch(`${base}/api/discord/user`, { headers: authHeaders });
    const userBody = await userRead.json();
    assert.equal(userRead.status, 200, JSON.stringify(userBody));
    assert.equal(userBody.user?.username, "social_cues");
    const guilds = await fetch(`${base}/api/discord/guilds`, { headers: authHeaders });
    const guildsBody = await guilds.json();
    assert.equal(guilds.status, 200, JSON.stringify(guildsBody));
    assert.equal(guildsBody.guilds?.[0]?.name, "Launch Room");

    await writeFile(mockMode, "html-user\n");
    const htmlUser = await fetch(`${base}/api/discord/user`, { headers: authHeaders });
    assert.equal(htmlUser.status, 500, await htmlUser.text());
    assert.equal(child.exitCode, null, output.text);
    await writeFile(mockMode, "html-guilds\n");
    const htmlGuilds = await fetch(`${base}/api/discord/guilds`, { headers: authHeaders });
    assert.equal(htmlGuilds.status, 500, await htmlGuilds.text());
    assert.equal(child.exitCode, null, output.text);
    const afterProbe = await storedDiscordAccount();
    assert.equal(decryptCredential(afterProbe.credential), ACCESS_TOKEN);
    assert.equal(afterProbe.profile?.guilds?.[0]?.id, GUILD_ID);
    await writeFile(mockMode, "rotate\n");

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishDiscord("discord-ok", directState);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const loggedOutState = await startDiscord();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOutCallback = await finishDiscord("discord-ok", loggedOutState, hostileHeaders);
    const loggedOutText = await loggedOutCallback.text();
    assert.equal(loggedOutCallback.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishDiscord("discord-ok", loggedOutState);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /Discord connected and token stored/);

    const wrongOwnerState = await startDiscord();
    const wrongOwner = await finishDiscord("discord-ok", wrongOwnerState, otherHeaders);
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);

    for (const [code, pattern] of [
      ["discord-null", /wasn(?:'|&#39;)t connected/],
      ["discord-empty", /wasn(?:'|&#39;)t connected/],
      ["discord-html", /wasn(?:'|&#39;)t connected/],
      ["discord-no-token", /wasn(?:'|&#39;)t connected/],
      ["discord-html-error", /wasn(?:'|&#39;)t connected/],
      ["discord-bad-expiry", /wasn(?:'|&#39;)t connected/],
      ["discord-zero-expiry", /wasn(?:'|&#39;)t connected/],
      ["discord-huge-expiry", /wasn(?:'|&#39;)t connected/],
      ["discord-no-user", /wasn(?:'|&#39;)t connected/],
      ["discord-bad-user", /wasn(?:'|&#39;)t connected/],
      ["discord-html-guilds", /Discord connected and token stored/]
    ]) {
      const attempt = await startDiscord();
      const response = await finishDiscord(code, attempt);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}`);
      assert.match(text, pattern, `${code}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</div>"))}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const guildFallback = await storedDiscordAccount();
    assert.equal(guildFallback.providerAccountId, USER_ID);
    assert.equal(guildFallback.profile?.guildCount, 0);
    assert.deepEqual(guildFallback.profile?.guilds, []);
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-discord-access-bad-expiry",
      "synthetic-discord-access-zero",
      "synthetic-discord-access-huge",
      "synthetic-discord-access-no-user",
      "synthetic-discord-access-bad-user",
      APP_SECRET
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    const cancelledState = await startDiscord();
    const cancelledResponse = await fetch(`${base}/api/oauth/discord/callback?error=access_denied&error_description=${encodeURIComponent("<img src=x onerror=alert(1)>")}&state=${encodeURIComponent(cancelledState)}`, {
      headers: authHeaders
    });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /Discord wasn(?:'|&#39;)t connected/);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes("onerror"), false);
    assert.equal(cancelledText.includes("<img"), false);
    const cancelledMatches = walkRecords(await readDocument(), value => value.provider === "discord" && value.state === cancelledState);
    assert.equal(cancelledMatches.some(item => item.ownerUserId), false);
    assert.equal(cancelledMatches.some(item => item.expiresAt && !item.ownerUserId), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishDiscord("discord-ok", cancelledState);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const providerErrorState = await startDiscord();
    const providerError = await fetch(`${base}/api/oauth/discord/callback?error=access_denied&error_description=${encodeURIComponent("provider said <b>no</b>")}&state=${encodeURIComponent(providerErrorState)}`, {
      headers: authHeaders
    });
    const providerErrorText = await providerError.text();
    assert.match(providerErrorText, /Discord wasn(?:'|&#39;)t connected/);
    assert.equal(providerErrorText.includes("provider said"), false);
    assert.equal(providerErrorText.includes("<b>"), false);
    const providerErrorReplay = await finishDiscord("discord-ok", providerErrorState);
    assert.equal(providerErrorReplay.status, 400);
    assert.match(await providerErrorReplay.text(), /already used/);

    const missingCodeState = await startDiscord();
    const missingCodeResponse = await fetch(`${base}/api/oauth/discord/callback?state=${encodeURIComponent(missingCodeState)}`, {
      headers: authHeaders
    });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /No Discord code received/);
    const missingCodeReplay = await finishDiscord("discord-ok", missingCodeState);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);

    const soonState = await startDiscord();
    const soonCallback = await finishDiscord("discord-soon", soonState);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Discord connected and token stored/);
    const soonAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(soonAccount.credential), SOON_TOKEN);
    assert.equal(decryptCredential(soonAccount.refreshCredential), SOON_REFRESH);
    assert.equal(soonAccount.profile?.guilds?.[0]?.id, GUILD_ID);
    assert.ok(secondsUntil(soonAccount.tokenExpiresAt) > 60 && secondsUntil(soonAccount.tokenExpiresAt) < 180, soonAccount.tokenExpiresAt);

    await writeFile(mockMode, "rotate\n");
    const rotated = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    assert.equal(rotated.status, 200, await rotated.text());
    const rotateCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(rotateCalls.length, 1);
    assert.equal(rotateCalls[0].secretInBody, true);
    assert.equal(rotateCalls[0].secretInUrl, false);
    assert.equal(rotateCalls[0].authorization, "");
    assert.equal(rotateCalls[0].clientId, APP_ID);
    assert.equal(rotateCalls[0].hasRefreshToken, true);
    const rotatedAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(rotatedAccount.credential), REFRESHED_TOKEN);
    assert.equal(decryptCredential(rotatedAccount.refreshCredential), ROTATED_REFRESH);
    assert.equal(rotatedAccount.profile?.guilds?.[0]?.id, GUILD_ID);
    assert.equal(rotatedAccount.status, "connected");
    assert.equal(rotatedAccount.needsReconnect, undefined);

    await writeFile(mockMode, "keep-refresh\n");
    const kept = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    assert.equal(kept.status, 200, await kept.text());
    const keptAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(keptAccount.credential), KEPT_ACCESS);
    assert.equal(decryptCredential(keptAccount.refreshCredential), ROTATED_REFRESH);
    assert.equal(keptAccount.profile?.guilds?.[0]?.id, GUILD_ID);
    assert.equal(keptAccount.needsReconnect, undefined);

    const stableAccess = decryptCredential(keptAccount.credential);
    const stableRefresh = decryptCredential(keptAccount.refreshCredential);
    await writeFile(mockMode, "fail\n");
    const failed = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    const failedBody = await failed.json();
    assert.equal(failed.status, 200, JSON.stringify(failedBody));
    assert.equal(failedBody.connectionState, "needs-reconnect");
    assert.equal(child.exitCode, null, output.text);
    const failedAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(failedAccount.credential), stableAccess);
    assert.equal(decryptCredential(failedAccount.refreshCredential), stableRefresh);
    assert.equal(failedAccount.profile?.guilds?.[0]?.id, GUILD_ID);
    assert.equal(failedAccount.needsReconnect, true);
    assert.match(failedAccount.lastTokenError || failedAccount.refreshError || "", /Discord refresh rejected by synthetic provider/);
    assert.notEqual(failedAccount.status, "connected");

    await writeFile(mockMode, "malformed\n");
    const malformed = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    assert.equal(malformed.status, 200, await malformed.text());
    assert.equal(child.exitCode, null, output.text);
    const malformedAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(malformedAccount.credential), stableAccess);
    assert.equal(decryptCredential(malformedAccount.refreshCredential), stableRefresh);

    await writeFile(mockMode, "html\n");
    const htmlRefresh = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    assert.equal(htmlRefresh.status, 200, await htmlRefresh.text());
    assert.equal(child.exitCode, null, output.text);
    const htmlAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(htmlAccount.credential), stableAccess);
    assert.equal(decryptCredential(htmlAccount.refreshCredential), stableRefresh);
    assert.equal(htmlAccount.needsReconnect, true);

    await writeFile(mockMode, "empty\n");
    const emptyRefresh = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    assert.equal(emptyRefresh.status, 200, await emptyRefresh.text());
    assert.equal(child.exitCode, null, output.text);

    await writeFile(mockMode, "bad-expiry\n");
    const badExpiry = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    assert.equal(badExpiry.status, 200, await badExpiry.text());
    assert.equal(child.exitCode, null, output.text);
    const badExpiryAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(badExpiryAccount.credential), stableAccess);
    assert.equal(decryptCredential(badExpiryAccount.refreshCredential), stableRefresh);

    await writeFile(mockMode, "save-fail\n");
    await writeFile(saveFailure, "1\n");
    const saveFailed = await fetch(`${base}/api/oauth/discord/status`, { headers: authHeaders });
    const saveFailedBody = await saveFailed.json();
    assert.equal(saveFailed.status, 200, JSON.stringify(saveFailedBody));
    assert.equal(saveFailedBody.connectionState, "needs-reconnect");
    assert.match(saveFailedBody.refreshError || "", /could not be saved/);
    assert.equal(child.exitCode, null, output.text);
    const savedAccount = await storedDiscordAccount();
    assert.equal(decryptCredential(savedAccount.credential), stableAccess);
    assert.equal(decryptCredential(savedAccount.refreshCredential), stableRefresh);
    assert.equal(savedAccount.profile?.guilds?.[0]?.id, GUILD_ID);
    assert.ok(secondsUntil(savedAccount.tokenExpiresAt) > 60 && secondsUntil(savedAccount.tokenExpiresAt) < 180, savedAccount.tokenExpiresAt);
    assert.equal(savedAccount.needsReconnect, true);
    assert.equal(JSON.stringify(await readDocument()).includes(SAVE_FAIL_TOKEN), false);
    assert.equal(JSON.stringify(await readDocument()).includes(APP_SECRET), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
