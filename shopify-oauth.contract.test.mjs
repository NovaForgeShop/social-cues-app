// Shopify OAuth checks. Runs the real Social Cues server with a fake Shopify Admin API.
// Does not call Shopify or any other outside service.
// Run from the repository root: node --test shopify-oauth.contract.test.mjs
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
const CANONICAL_SHOPIFY_CALLBACK = "https://shopify-dashboard.example.test/api/oauth/shopify/callback";
const ENCRYPTION_KEY = "shopify-oauth-test-encryption-key";
const SESSION_SECRET = "shopify-oauth-test-session-secret";
const CLIENT_ID = "a".repeat(32);
const CLIENT_SECRET = `shpss_${"b".repeat(32)}`;
const ACCESS_TOKEN = "synthetic-shopify-access-ok";
const EXPIRING_TOKEN = "synthetic-shopify-access-expiring";
const REFRESH_TOKEN = "synthetic-shopify-refresh-ok";
const SHOP = "social-cues-oauth.myshopify.com";
const OTHER_SHOP = "other-store.myshopify.com";
const ONE_HOUR = 60 * 60;
const HUGE_SECONDS = 90 * 24 * 60 * 60 + 1;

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

function shopifyAccounts(document) {
  return walkRecords(document, value => value.platform === "shopify" && value.oauthProvider === "shopify" && value.providerAccountId);
}

function shopifyHmac(params, secret = CLIENT_SECRET) {
  const grouped = new Map();
  for (const [key, value] of params.entries()) {
    if (key === "hmac" || key === "signature") continue;
    const values = grouped.get(key) || [];
    values.push(value);
    grouped.set(key, values);
  }
  const message = [...grouped.keys()].sort().map(key => `${key}=${grouped.get(key).join(",")}`).join("&");
  return crypto.createHmac("sha256", secret).update(message).digest("hex");
}

function shopifyCallbackQuery({ shop = SHOP, state = "", code = "", error = "", errorDescription = "", includeHmac = true, hmacSecret = CLIENT_SECRET, hmacValue = "", extra = {} } = {}) {
  const params = new URLSearchParams();
  if (code) params.set("code", code);
  if (shop) params.set("shop", shop);
  if (state) params.set("state", state);
  params.set("timestamp", "1786834800");
  if (error) params.set("error", error);
  if (errorDescription) params.set("error_description", errorDescription);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  if (includeHmac) params.set("hmac", hmacValue || shopifyHmac(params, hmacSecret));
  return `/api/oauth/shopify/callback?${params.toString()}`;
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "SHOPIFY_OAUTH_MOCK_LOG", "SHOPIFY_OAUTH_MOCK_MODE"].includes(name)) {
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

test("Shopify redirect URI is canonical, shop domain is strict, and callback state is owner-bound", () => {
  const redirect = block(serverSource, "function shopifyRedirectUri()", "function etsyRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(shopifyPublicAppUrl\)/);
  assert.match(redirect, /\/api\/oauth\/shopify\/callback/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  const shopCheck = block(serverSource, "function strictShopifyShopDomain(", "function normalizeShopifyShop(");
  assert.match(shopCheck, /\^\[a-z0-9\]\[a-z0-9-\]\*\\\.myshopify\\\.com\$/);
  const normalize = block(serverSource, "function normalizeShopifyShop(", "function shopifyShopForOAuthStart(");
  assert.doesNotMatch(normalize, /https\?:|headers\.host|x-forwarded-host/);
  const authorize = block(serverSource, "function shopifyOAuthUrl(", "function verifyShopifyHmac(");
  assert.match(authorize, /strictShopifyShopDomain\(shop\)/);
  assert.match(authorize, /opaque server nonce/);
  assert.doesNotMatch(authorize, /code_challenge:|code_verifier:/);
  const hmac = block(serverSource, "function verifyShopifyHmac(", "function shopifyExpiryProvided(");
  assert.match(hmac, /crypto\.createHmac\("sha256", shopifyClientSecret\)/);
  assert.match(hmac, /crypto\.timingSafeEqual/);
  assert.match(hmac, /key === "hmac" \|\| key === "signature"/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/shopify/start"', 'url.pathname === "/api/oauth/shopify/callback"');
  assert.match(start, /if \(!session\?\.user\) return html\(res, 401/);
  assert.match(start, /opaque: true/);
  assert.match(start, /shopifyOAuthSetupPage\(\)/);
  assert.match(start, /shopifyShopForOAuthStart\(url\)/);
  assert.doesNotMatch(start, /headers\.host|x-forwarded-host/);
  const connect = block(serverSource, 'provider === "shopify"', 'provider === "linkedin"');
  assert.match(connect, /if \(!session\?\.user\) return json\(res, 401/);
  assert.match(connect, /opaque: true/);
  assert.match(connect, /shopifyShopForOAuthStart\(url\)/);
  const callback = block(serverSource, 'url.pathname === "/api/oauth/shopify/callback"', 'url.pathname === "/api/oauth/twitch/start"');
  assert.match(callback, /allowSignedRecovery: false/);
  assert.match(callback, /requireSessionOwner: true/);
  assert.match(callback, /strictShopifyShopDomain\(url\.searchParams\.get\("shop"\)/);
  assert.match(callback, /await saveModel\(sharedModel\)/);
  assert.match(callback, /oauthCancelledBody\("Shopify"/);
  assert.match(callback, /oauthStateRejectedBody\("Shopify"/);
  assert.match(callback, /The Shopify HMAC did not validate/);
  assert.match(callback, /The Shopify shop did not match the store that started this connection/);
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("oauthCancelledBody(\"Shopify\"") || callback.indexOf("consumeOAuthState") < callback.indexOf("oauthStateRejectedBody(\"Shopify\""));
  assert.ok(callback.indexOf("consumeOAuthState") < callback.indexOf("The Shopify HMAC did not validate"));
  assert.ok(callback.indexOf("await saveModel(sharedModel)") < callback.indexOf("Shopify callback incomplete"));
  const exchange = block(serverSource, "async function exchangeShopifyCode(", "const shopifyRefreshInFlight");
  assert.match(exchange, /readShopifyJson/);
  assert.match(exchange, /strictShopifyShopDomain/);
  assert.match(exchange, /Shopify token exchange returned no access token/);
  assert.match(exchange, /Shopify token exchange returned an unusable expiry/);
  assert.match(exchange, /Shopify token exchange returned an unusable response/);
  assert.match(exchange, /shopifyShopIdentity/);
  assert.match(exchange, /shopifyAccessTokenExpiresAt/);
  assert.match(exchange, /expiring: 1/);
  assert.match(exchange, /refresh_token_expires_in/);
  assert.doesNotMatch(exchange, /response\.json\(/);
  assert.match(serverSource, /async function refreshShopifyAccount/);
  assert.match(serverSource, /shopifyRefreshInFlight/);
  assert.match(serverSource, /grant_type: "refresh_token"/);
  assert.match(serverSource, /shopify: refreshShopifyAccount/);
  assert.match(serverSource, /async function persistShopifyIntegrationState/);
  assert.match(serverSource, /A user-scoped workspace model must never/);
  assert.equal(serverSource.includes('"/api/oauth/shopify/debug'), false);
  assert.equal(serverSource.includes('"/api/oauth/shopify/diagnostic'), false);
  assert.equal(serverSource.includes('"/api/shopify/debug'), false);
});

test("Shopify OAuth fails closed until the client id and secret are configured", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "shopify-oauth-missing-"));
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
      SHOPIFY_PUBLIC_APP_URL: "https://shopify-dashboard.example.test",
      SHOPIFY_SHOP_DOMAIN: SHOP,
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
    for (const route of ["/api/oauth/shopify/start", "/api/oauth/connect-url?provider=shopify"]) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: hostileHeaders });
      const text = await start.text();
      assert.equal(start.status, 401, `${route} ${text}`);
      assert.equal(start.headers.get("location"), null);
      assert.equal(text.includes("attacker.example"), false);
      assert.equal(text.includes("myshopify.com/admin/oauth/authorize"), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
    }
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Shopify Setup Owner",
        email: `barton.cory.m+shopify-missing-${Date.now()}@gmail.com`,
        password: "shopify-oauth-password-2026",
        workspaceName: "Shopify Setup Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const headers = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };
    const setup = await fetch(`${base}/api/oauth/shopify/start?shop=${encodeURIComponent("https://evil.example/admin")}`, { redirect: "manual", headers });
    const setupText = await setup.text();
    assert.equal(setup.status, 200, setupText);
    assert.equal(setup.headers.get("location"), null);
    assert.match(setupText, /Shopify app credentials needed/);
    assert.match(setupText, /SHOPIFY_CLIENT_ID/);
    assert.match(setupText, /SHOPIFY_CLIENT_SECRET/);
    assert.match(setupText, /https:\/\/shopify-dashboard\.example\.test\/api\/oauth\/shopify\/callback/);
    assert.equal(setupText.includes("attacker.example"), false);
    assert.equal(setupText.includes("127.0.0.1:9"), false);
    assert.equal(setupText.includes("evil.example"), false);
    assert.equal(setupText.includes("<img"), false);
    const connect = await fetch(`${base}/api/oauth/connect-url?provider=shopify&shop=${encodeURIComponent(SHOP)}`, { headers });
    const connectBody = await connect.json();
    assert.equal(connect.status, 409);
    assert.equal(connectBody.ok, false);
    assert.deepEqual(connectBody.missingEnv, [
      "SHOPIFY_CLIENT_ID (32-character Shopify client ID/API key)",
      "SHOPIFY_CLIENT_SECRET (shpss_ client secret)"
    ]);
    assert.equal(connectBody.url, undefined);
    assert.equal(JSON.stringify(connectBody).includes("admin/oauth/authorize"), false);
    assert.equal(JSON.stringify(connectBody).includes("attacker.example"), false);
    assert.equal(output.text.includes("admin/oauth/access_token"), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Shopify callback, shop binding, HMAC, malformed replies, and rejected state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "shopify-oauth-"));
  const mockLog = path.join(dataDir, "shopify-mock.ndjson");
  const mockMode = path.join(dataDir, "shopify-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "ok\n");
  await writeFile(guardPath, `
import { appendFile, readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.SHOPIFY_OAUTH_MOCK_LOG || "";
const modePath = process.env.SHOPIFY_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const shop = ${JSON.stringify(SHOP)};
const otherShop = ${JSON.stringify(OTHER_SHOP)};

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function tokenBody(accessToken, extras = {}) {
  return { access_token: accessToken, scope: "read_products,read_marketing_events,write_marketing_events", ...extras };
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    const shopHost = target.hostname === shop || target.hostname === otherShop || target.hostname.endsWith(".myshopify.com");
    if (!shopHost) {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    let parsed = {};
    if (String(headers.get("content-type") || "").includes("application/json")) {
      try { parsed = JSON.parse(String(init.body || "{}")); } catch { parsed = {}; }
    }
    const accessToken = headers.get("x-shopify-access-token") || "";
    await record({
      host: target.hostname,
      path: target.pathname,
      method,
      code: typeof parsed.code === "string" ? parsed.code : "",
      clientIdMatches: parsed.client_id === ${JSON.stringify(CLIENT_ID)},
      clientSecretMatches: parsed.client_secret === ${JSON.stringify(CLIENT_SECRET)},
      accessTokenPresent: Boolean(accessToken),
      expiring: parsed.expiring ?? null,
      grantType: typeof parsed.grant_type === "string" ? parsed.grant_type : "",
      refreshTokenPresent: typeof parsed.refresh_token === "string" && parsed.refresh_token.length > 0
    });
    if (target.pathname === "/admin/oauth/authorize") {
      throw new Error("Shopify authorize host must not be called by the server");
    }
    if (target.pathname === "/admin/oauth/access_token") {
      const code = typeof parsed.code === "string" ? parsed.code : "";
      if (code === "sh-null") return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      if (code === "sh-empty") return new Response("", { status: 200 });
      if (code === "sh-html") return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      if (code === "sh-no-token") return jsonResponse({ scope: "read_products" });
      if (code === "sh-html-error") return jsonResponse({ error_description: "<img src=x onerror=alert(1)>" }, 400);
      if (code === "sh-bad-expiry") return jsonResponse(tokenBody("synthetic-shopify-access-bad-expiry", { expires_in: "nope" }));
      if (code === "sh-zero-expiry") return jsonResponse(tokenBody("synthetic-shopify-access-zero", { expires_in: 0 }));
      if (code === "sh-huge-expiry") return jsonResponse(tokenBody("synthetic-shopify-access-huge", { expires_in: ${HUGE_SECONDS} }));
      if (code === "sh-shop-html") return jsonResponse(tokenBody("synthetic-shopify-access-shop-html"));
      if (code === "sh-shop-null") return jsonResponse(tokenBody("synthetic-shopify-access-shop-null"));
      if (code === "sh-shop-mismatch") return jsonResponse(tokenBody("synthetic-shopify-access-shop-mismatch"));
      if (parsed.grant_type === "refresh_token") {
        const refreshToken = typeof parsed.refresh_token === "string" ? parsed.refresh_token : "";
        if (refreshToken === "synthetic-shopify-refresh-fail") return jsonResponse({ error: "temporarily_unavailable" }, 503);
        if (refreshToken === "synthetic-shopify-refresh-soon" || refreshToken === "synthetic-shopify-refresh-rotated") {
          return jsonResponse(tokenBody("synthetic-shopify-access-rotated", {
            expires_in: ${ONE_HOUR},
            refresh_token: "synthetic-shopify-refresh-rotated",
            refresh_token_expires_in: 7776000
          }));
        }
        return jsonResponse({ error: "invalid_request", error_description: "This request requires an active refresh_token" }, 401);
      }
      if (code === "sh-soon") return jsonResponse(tokenBody("synthetic-shopify-access-soon", { expires_in: 90, refresh_token: "synthetic-shopify-refresh-soon", refresh_token_expires_in: 7776000 }));
      if (code === "sh-refresh-fail") return jsonResponse(tokenBody("synthetic-shopify-access-refresh-fail", { expires_in: 90, refresh_token: "synthetic-shopify-refresh-fail", refresh_token_expires_in: 7776000 }));
      if (code === "sh-expiring") return jsonResponse(tokenBody(${JSON.stringify(EXPIRING_TOKEN)}, { expires_in: ${ONE_HOUR}, refresh_token: ${JSON.stringify(REFRESH_TOKEN)}, refresh_token_expires_in: 7776000 }));
      if (code === "sh-ok") return jsonResponse(tokenBody(${JSON.stringify(ACCESS_TOKEN)}));
      return jsonResponse({ error_description: "unknown synthetic code" }, 400);
    }
    if (target.pathname.endsWith("/graphql.json")) {
      const mode = (await readFile(modePath, "utf8").catch(() => "ok")).trim();
      if (mode === "shop-html" || accessToken.includes("shop-html")) {
        return new Response("<html><img src=x onerror=alert(1)></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (mode === "shop-empty" || accessToken.includes("shop-null")) return new Response("", { status: 200 });
      if (accessToken.includes("shop-mismatch")) {
        return jsonResponse({ data: { shop: { id: "gid://shopify/Shop/2", name: "Other", myshopifyDomain: otherShop } } });
      }
      return jsonResponse({ data: { shop: { id: "gid://shopify/Shop/9", name: "Social Cues", myshopifyDomain: target.hostname } } });
    }
    await record({ blocked: target.origin, path: target.pathname, unexpected: true });
    throw new Error("Unexpected Shopify path");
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
      SHOPIFY_PUBLIC_APP_URL: "https://shopify-dashboard.example.test",
      SHOPIFY_SHOP_DOMAIN: SHOP,
      SHOPIFY_API_VERSION: "2026-07",
      SHOPIFY_CLIENT_ID: CLIENT_ID,
      SHOPIFY_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      SHOPIFY_OAUTH_MOCK_LOG: mockLog,
      SHOPIFY_OAUTH_MOCK_MODE: mockMode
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

  async function storedShopifyAccount() {
    const accounts = shopifyAccounts(await readDocument());
    assert.ok(accounts.length >= 1, "Shopify account was not stored");
    return accounts[accounts.length - 1];
  }

  try {
    await waitForServer(base, child, () => output.text);
    const loggedOutStart = await fetch(`${base}/api/oauth/shopify/start?shop=${encodeURIComponent(SHOP)}`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(loggedOutStart.status, 401);
    assert.equal(loggedOutStart.headers.get("location"), null);
    const loggedOutConnect = await fetch(`${base}/api/oauth/connect-url?provider=shopify&shop=${encodeURIComponent(SHOP)}`, { headers: hostileHeaders });
    assert.equal(loggedOutConnect.status, 401);
    assert.equal((await readCalls()).length, 0);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const badCallback = await fetch(`${base}${shopifyCallbackQuery({ code: "sh-ok", state: hostileState })}`, { headers: hostileHeaders });
    const badText = await badCallback.text();
    assert.equal(badCallback.status, 400);
    assert.match(badText, /Shopify wasn(?:'|&#39;)t connected/);
    assert.match(badText, /already used/);
    assert.equal(badText.includes("<img"), false);
    assert.equal(badText.includes("onerror"), false);
    assert.equal((await readCalls()).length, 0);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Shopify Owner",
        email: `barton.cory.m+shopify-oauth-${Date.now()}@gmail.com`,
        password: "shopify-oauth-password-2026",
        workspaceName: "Shopify OAuth Workspace"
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
        name: "Shopify Other",
        email: `barton.cory.m+shopify-oauth-other-${Date.now()}@gmail.com`,
        password: "shopify-oauth-password-2026",
        workspaceName: "Shopify Other Workspace"
      })
    });
    const otherBody = await otherSignup.json();
    assert.equal(otherSignup.status, 200, JSON.stringify(otherBody));
    const otherHeaders = { ...hostileHeaders, Authorization: `Bearer ${otherBody.session?.token || ""}` };

    async function startShopify(route = `/api/oauth/shopify/start?shop=${encodeURIComponent(SHOP)}`) {
      const start = await fetch(`${base}${route}`, { redirect: "manual", headers: authHeaders });
      const isConnect = route.includes("connect-url");
      const bodyText = await start.text();
      assert.equal(start.status, isConnect ? 200 : 302, bodyText);
      const location = new URL(isConnect ? JSON.parse(bodyText).url : start.headers.get("location"));
      assert.equal(location.protocol, "https:");
      assert.equal(location.hostname, SHOP);
      assert.equal(location.pathname, "/admin/oauth/authorize");
      assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_SHOPIFY_CALLBACK);
      assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
      assert.equal(location.searchParams.has("client_secret"), false);
      assert.equal(location.href.includes(CLIENT_SECRET), false);
      assert.equal(location.href.includes("attacker.example"), false);
      assert.equal(location.href.includes("127.0.0.1"), false);
      const state = location.searchParams.get("state") || "";
      assert.match(state, /^state-/);
      assert.equal(state.includes(ownerId), false);
      assert.equal(state.includes(CLIENT_SECRET), false);
      const document = await readDocument();
      const record = walkRecords(document, value => value.provider === "shopify" && value.state === state)[0];
      assert.equal(record?.ownerUserId, ownerId);
      assert.equal(record?.shop, SHOP);
      assert.equal(record?.redirectUri, CANONICAL_SHOPIFY_CALLBACK);
      return state;
    }

    async function finishShopify(code, state, { shop = SHOP, headers = authHeaders, includeHmac = true, hmacValue = "", extra = {} } = {}) {
      const route = shopifyCallbackQuery({ code, state, shop, includeHmac, hmacValue, extra });
      return fetch(`${base}${route}`, { headers });
    }

    const rejectedShops = [
      "evil.com",
      "https://evil.com/admin",
      "http://169.254.169.254/latest/meta-data",
      "169.254.169.254",
      "localhost",
      "127.0.0.1",
      `${SHOP}.evil.com`,
      `${SHOP}/admin`,
      `${SHOP}:443`,
      `${SHOP}@evil.com`,
      `https://${SHOP}`,
      "//evil.com",
      "my-store",
      "javascript:alert(1)",
      "\"><img src=x onerror=alert(1)>"
    ];
    for (const shop of rejectedShops) {
      const callsBefore = (await readCalls()).length;
      const rejected = await fetch(`${base}/api/oauth/shopify/start?shop=${encodeURIComponent(shop)}`, { redirect: "manual", headers: authHeaders });
      const rejectedText = await rejected.text();
      assert.equal(rejected.status, 200, `${shop} ${rejectedText}`);
      assert.equal(rejected.headers.get("location"), null, shop);
      assert.match(rejectedText, /Shopify store domain needed/);
      assert.equal(rejectedText.includes("<img"), false, shop);
      assert.equal(rejectedText.includes("169.254.169.254"), false, shop);
      const connect = await fetch(`${base}/api/oauth/connect-url?provider=shopify&shop=${encodeURIComponent(shop)}`, { headers: authHeaders });
      const connectBody = await connect.json();
      assert.equal(connect.status, 409, shop);
      assert.equal(connectBody.url, undefined, shop);
      assert.equal((await readCalls()).length, callsBefore, shop);
    }

    const uppercase = await fetch(`${base}/api/oauth/shopify/start?shop=${encodeURIComponent("Social-Cues-OAuth.myshopify.com")}`, { redirect: "manual", headers: authHeaders });
    assert.equal(uppercase.status, 302);
    const uppercaseLocation = new URL(uppercase.headers.get("location"));
    assert.equal(uppercaseLocation.hostname, SHOP);
    assert.equal(uppercaseLocation.searchParams.get("redirect_uri"), CANONICAL_SHOPIFY_CALLBACK);

    const connectState = await startShopify(`/api/oauth/connect-url?provider=shopify&shop=${encodeURIComponent(SHOP)}`);
    const directState = await startShopify();
    assert.notEqual(connectState, directState);
    assert.equal((await readCalls()).some(call => call.path === "/admin/oauth/authorize"), false);

    const callsBeforeOk = (await readCalls()).length;
    const okCallback = await finishShopify("sh-ok", directState);
    const okText = await okCallback.text();
    assert.equal(okCallback.status, 200, okText.slice(okText.indexOf("<h1>"), okText.indexOf("</h1>") + 5));
    assert.match(okText, /Shopify connected and token stored/);
    assert.equal(okText.includes(ACCESS_TOKEN), false);
    assert.equal(okText.includes(CLIENT_SECRET), false);
    const okCalls = (await readCalls()).slice(callsBeforeOk);
    assert.deepEqual(okCalls.map(call => `${call.method} ${call.host} ${call.path}`), [
      `POST ${SHOP} /admin/oauth/access_token`,
      `POST ${SHOP} /admin/api/2026-07/graphql.json`
    ]);
    assert.equal(okCalls[0].code, "sh-ok");
    assert.equal(okCalls[0].expiring, 1);
    assert.equal(okCalls[0].clientIdMatches, true);
    assert.equal(okCalls[0].clientSecretMatches, true);
    assert.equal(okCalls[1].accessTokenPresent, true);
    const stored = await storedShopifyAccount();
    assert.equal(stored.providerAccountId, SHOP);
    assert.equal(stored.handle, SHOP);
    assert.equal(stored.status, "connected");
    assert.equal(stored.tokenExpiresAt, undefined);
    assert.equal(stored.refreshCredential, null);
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.deepEqual(stored.scopes, ["read_products", "read_marketing_events", "write_marketing_events"]);
    const status = await fetch(`${base}/api/oauth/shopify/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.redirectUri, CANONICAL_SHOPIFY_CALLBACK);
    assert.equal(JSON.stringify(statusBody).includes(CLIENT_SECRET), false);
    assert.equal(JSON.stringify(statusBody).includes(ACCESS_TOKEN), false);
    const storeContext = await fetch(`${base}/api/shopify/store-context`, { headers: authHeaders });
    const storeBody = await storeContext.json();
    assert.equal(storeContext.status, 200, JSON.stringify(storeBody));
    assert.equal(storeBody.shop?.myshopifyDomain, SHOP);
    assert.equal(JSON.stringify(storeBody).includes(ACCESS_TOKEN), false);

    await writeFile(mockMode, "shop-html\n");
    const htmlShop = await fetch(`${base}/api/shopify/store-context`, { headers: authHeaders });
    const htmlShopBody = await htmlShop.json();
    assert.equal(htmlShop.status, 502, JSON.stringify(htmlShopBody));
    assert.equal(htmlShopBody.ok, false);
    assert.equal(htmlShopBody.error, "Shopify returned an unusable response.");
    assert.equal(JSON.stringify(htmlShopBody).includes("<img"), false);
    assert.equal(JSON.stringify(htmlShopBody).includes(ACCESS_TOKEN), false);
    assert.equal(child.exitCode, null, output.text);
    const afterHtmlShop = await storedShopifyAccount();
    assert.equal(decryptCredential(afterHtmlShop.credential), ACCESS_TOKEN);
    assert.equal(afterHtmlShop.status, "connected");
    await writeFile(mockMode, "ok\n");

    const callCountAfterOk = (await readCalls()).length;
    const replay = await finishShopify("sh-ok", directState);
    const replayText = await replay.text();
    assert.equal(replay.status, 400);
    assert.match(replayText, /already used/);
    assert.equal((await readCalls()).length, callCountAfterOk);

    const loggedOutState = await startShopify();
    const callsBeforeLoggedOut = (await readCalls()).length;
    const loggedOutCallback = await finishShopify("sh-ok", loggedOutState, { headers: hostileHeaders });
    const loggedOutText = await loggedOutCallback.text();
    assert.equal(loggedOutCallback.status, 400);
    assert.match(loggedOutText, /wasn(?:'|&#39;)t connected/);
    assert.equal((await readCalls()).length, callsBeforeLoggedOut);
    const ownerAfterLoggedOut = await finishShopify("sh-ok", loggedOutState);
    assert.equal(ownerAfterLoggedOut.status, 200);
    assert.match(await ownerAfterLoggedOut.text(), /Shopify connected and token stored/);

    const wrongOwnerState = await startShopify();
    const wrongOwner = await finishShopify("sh-ok", wrongOwnerState, { headers: otherHeaders });
    const wrongOwnerText = await wrongOwner.text();
    assert.equal(wrongOwner.status, 400);
    assert.match(wrongOwnerText, /wasn(?:'|&#39;)t connected/);
    const ownerAfterWrong = await finishShopify("sh-ok", wrongOwnerState);
    assert.equal(ownerAfterWrong.status, 200);
    assert.match(await ownerAfterWrong.text(), /Shopify connected and token stored/);

    const missingHmacState = await startShopify();
    const callsBeforeMissingHmac = (await readCalls()).length;
    const missingHmac = await finishShopify("sh-ok", missingHmacState, { includeHmac: false });
    const missingHmacText = await missingHmac.text();
    assert.equal(missingHmac.status, 400, missingHmacText);
    assert.match(missingHmacText, /HMAC did not validate/);
    assert.equal((await readCalls()).length, callsBeforeMissingHmac);
    const missingHmacReplay = await finishShopify("sh-ok", missingHmacState);
    assert.equal(missingHmacReplay.status, 400);
    assert.match(await missingHmacReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeMissingHmac);

    const tamperedState = await startShopify();
    const tamperedParams = new URLSearchParams({ code: "sh-ok", shop: SHOP, state: tamperedState, timestamp: "1786834800" });
    const tamperedHmac = shopifyHmac(tamperedParams).replace(/.$/, char => char === "0" ? "1" : "0");
    const callsBeforeTamper = (await readCalls()).length;
    const tampered = await finishShopify("sh-ok", tamperedState, { hmacValue: tamperedHmac });
    const tamperedText = await tampered.text();
    assert.equal(tampered.status, 400, tamperedText);
    assert.match(tamperedText, /HMAC did not validate/);
    assert.equal((await readCalls()).length, callsBeforeTamper);
    const tamperedReplay = await finishShopify("sh-ok", tamperedState);
    assert.equal(tamperedReplay.status, 400);
    assert.match(await tamperedReplay.text(), /already used/);

    const signatureState = await startShopify();
    const signatureCallback = await finishShopify("sh-ok", signatureState, { extra: { signature: "legacy-signature" } });
    const signatureText = await signatureCallback.text();
    assert.equal(signatureCallback.status, 200, signatureText);
    assert.match(signatureText, /Shopify connected and token stored/);

    for (const [code, pattern] of [
      ["sh-null", /wasn(?:'|&#39;)t connected/],
      ["sh-empty", /wasn(?:'|&#39;)t connected/],
      ["sh-html", /wasn(?:'|&#39;)t connected/],
      ["sh-no-token", /wasn(?:'|&#39;)t connected/],
      ["sh-html-error", /wasn(?:'|&#39;)t connected/],
      ["sh-bad-expiry", /wasn(?:'|&#39;)t connected/],
      ["sh-zero-expiry", /wasn(?:'|&#39;)t connected/],
      ["sh-huge-expiry", /wasn(?:'|&#39;)t connected/],
      ["sh-shop-html", /wasn(?:'|&#39;)t connected/],
      ["sh-shop-null", /wasn(?:'|&#39;)t connected/],
      ["sh-shop-mismatch", /wasn(?:'|&#39;)t connected/]
    ]) {
      const attempt = await startShopify();
      const response = await finishShopify(code, attempt);
      const text = await response.text();
      assert.equal(response.status, 200, `${code} status ${response.status}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</div>"))}`);
      assert.match(text, pattern, `${code}: ${text.slice(text.indexOf("<h1>"), text.indexOf("</div>"))}`);
      assert.equal(text.includes("<img"), false, text);
      assert.equal(child.exitCode, null, `${code} crashed the server\n${output.text}`);
    }
    const afterMalformed = JSON.stringify(await readDocument());
    for (const leaked of [
      "synthetic-shopify-access-bad-expiry",
      "synthetic-shopify-access-zero",
      "synthetic-shopify-access-huge",
      "synthetic-shopify-access-shop-html",
      "synthetic-shopify-access-shop-null",
      "synthetic-shopify-access-shop-mismatch",
      CLIENT_SECRET,
      ACCESS_TOKEN,
      EXPIRING_TOKEN,
      REFRESH_TOKEN
    ]) {
      assert.equal(afterMalformed.includes(leaked), false, leaked);
    }

    const cancelledState = await startShopify();
    const cancelledResponse = await fetch(`${base}${shopifyCallbackQuery({ state: cancelledState, error: "access_denied", errorDescription: "<img src=x onerror=alert(1)>" })}`, { headers: authHeaders });
    const cancelledText = await cancelledResponse.text();
    assert.equal(cancelledResponse.status, 200, cancelledText);
    assert.match(cancelledText, /Shopify wasn(?:'|&#39;)t connected/);
    assert.equal(cancelledText.includes("<img"), false);
    assert.equal(cancelledText.includes("onerror"), false);
    assert.equal(cancelledText.includes("<img"), false);
    const cancelledMatches = walkRecords(await readDocument(), value => value.provider === "shopify" && value.state === cancelledState);
    assert.equal(cancelledMatches.some(item => item.ownerUserId), false);
    assert.equal(cancelledMatches.some(item => item.expiresAt && !item.ownerUserId), true);
    const callsBeforeCancelReplay = (await readCalls()).length;
    const cancelledReplay = await finishShopify("sh-ok", cancelledState);
    assert.equal(cancelledReplay.status, 400);
    assert.match(await cancelledReplay.text(), /already used/);
    assert.equal((await readCalls()).length, callsBeforeCancelReplay);

    const providerErrorState = await startShopify();
    const providerError = await fetch(`${base}${shopifyCallbackQuery({ state: providerErrorState, error: "access_denied", errorDescription: "provider said <b>no</b>" })}`, { headers: authHeaders });
    const providerErrorText = await providerError.text();
    assert.match(providerErrorText, /Shopify wasn(?:'|&#39;)t connected/);
    assert.equal(providerErrorText.includes("provider said"), false);
    assert.equal(providerErrorText.includes("<b>"), false);
    const providerErrorReplay = await finishShopify("sh-ok", providerErrorState);
    assert.equal(providerErrorReplay.status, 400);
    assert.match(await providerErrorReplay.text(), /already used/);

    const missingCodeState = await startShopify();
    const callsBeforeMissingCode = (await readCalls()).length;
    const missingCodeResponse = await fetch(`${base}${shopifyCallbackQuery({ state: missingCodeState })}`, { headers: authHeaders });
    const missingCodeText = await missingCodeResponse.text();
    assert.equal(missingCodeResponse.status, 200, missingCodeText);
    assert.match(missingCodeText, /Shopify callback incomplete/);
    assert.equal((await readCalls()).length, callsBeforeMissingCode);
    const missingCodeReplay = await finishShopify("sh-ok", missingCodeState);
    assert.equal(missingCodeReplay.status, 400);
    assert.match(await missingCodeReplay.text(), /already used/);

    const mismatchState = await startShopify();
    const callsBeforeMismatch = (await readCalls()).length;
    const mismatch = await finishShopify("sh-ok", mismatchState, { shop: OTHER_SHOP });
    const mismatchText = await mismatch.text();
    assert.equal(mismatch.status, 400, mismatchText);
    assert.match(mismatchText, /shop did not match/);
    assert.equal((await readCalls()).length, callsBeforeMismatch);
    const mismatchReplay = await finishShopify("sh-ok", mismatchState);
    assert.equal(mismatchReplay.status, 400);
    assert.match(await mismatchReplay.text(), /already used/);

    const ssrfState = await startShopify();
    const callsBeforeSsrf = (await readCalls()).length;
    const ssrf = await finishShopify("sh-ok", ssrfState, { shop: "http://169.254.169.254/latest/meta-data" });
    const ssrfText = await ssrf.text();
    assert.equal(ssrf.status, 400, ssrfText);
    assert.match(ssrfText, /shop did not match/);
    assert.equal(ssrfText.includes("169.254.169.254"), false);
    assert.equal((await readCalls()).filter(call => call.blocked).length, 0);
    assert.equal((await readCalls()).length, callsBeforeSsrf);
    const ssrfReplay = await finishShopify("sh-ok", ssrfState);
    assert.equal(ssrfReplay.status, 400);
    assert.match(await ssrfReplay.text(), /already used/);

    const expiringState = await startShopify();
    const expiringCallback = await finishShopify("sh-expiring", expiringState);
    assert.equal(expiringCallback.status, 200);
    assert.match(await expiringCallback.text(), /Shopify connected and token stored/);
    const expiringAccount = await storedShopifyAccount();
    assert.equal(decryptCredential(expiringAccount.credential), EXPIRING_TOKEN);
    assert.equal(decryptCredential(expiringAccount.refreshCredential), REFRESH_TOKEN);
    assert.equal(expiringAccount.status, "connected");
    assert.ok(secondsUntil(expiringAccount.tokenExpiresAt) > ONE_HOUR - 120 && secondsUntil(expiringAccount.tokenExpiresAt) < ONE_HOUR + 30, expiringAccount.tokenExpiresAt);
    assert.ok(secondsUntil(expiringAccount.refreshTokenExpiresAt) > 7776000 - 180 && secondsUntil(expiringAccount.refreshTokenExpiresAt) < 7776000 + 30, expiringAccount.refreshTokenExpiresAt);
    const expiringStatus = await fetch(`${base}/api/oauth/shopify/status`, { headers: authHeaders });
    const expiringStatusBody = await expiringStatus.json();
    assert.equal(expiringStatusBody.connected, true);
    assert.equal(JSON.stringify(expiringStatusBody).includes(EXPIRING_TOKEN), false);
    assert.equal(JSON.stringify(expiringStatusBody).includes(REFRESH_TOKEN), false);
    assert.equal(JSON.stringify(await readDocument()).includes(CLIENT_SECRET), false);

    const soonState = await startShopify();
    const soonCallback = await finishShopify("sh-soon", soonState);
    assert.equal(soonCallback.status, 200);
    assert.match(await soonCallback.text(), /Shopify connected and token stored/);
    const soonAccount = await storedShopifyAccount();
    assert.equal(decryptCredential(soonAccount.credential), "synthetic-shopify-access-soon");
    const beforeRefresh = await readDocument();
    beforeRefresh.shared = beforeRefresh.shared || {};
    beforeRefresh.shared.authPromoClaims = [{ id: "promo-shopify-refresh-keep", code: "SHOPREFRESH", email: "refresh@example.com" }];
    beforeRefresh.shared.heygenOAuthStates = Array.isArray(beforeRefresh.shared.heygenOAuthStates) ? beforeRefresh.shared.heygenOAuthStates : [];
    beforeRefresh.shared.heygenOAuthStates.push({
      provider: "heygen",
      stateHash: "shopify-refresh-heygen-keep",
      actorId: "other-user",
      expiresAt: Date.now() + 10 * 60 * 1000
    });
    beforeRefresh.shared.billing = beforeRefresh.shared.billing || {};
    beforeRefresh.shared.billing.paidEmails = [{ email: "shopify-refresh-paid@example.com", active: true }];
    beforeRefresh.shared.billing.webhookEvents = [{ id: "wh-shopify-refresh-keep" }];
    beforeRefresh.shared.billing.stripeEvents = [{ id: "st-shopify-refresh-keep" }];
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(beforeRefresh));
    const refreshCallsBefore = (await readCalls()).filter(call => call.grantType === "refresh_token").length;
    const [firstRefreshRead, secondRefreshRead] = await Promise.all([
      fetch(`${base}/api/shopify/store-context`, { headers: authHeaders }),
      fetch(`${base}/api/shopify/store-context`, { headers: authHeaders })
    ]);
    assert.equal(firstRefreshRead.status, 200, await firstRefreshRead.text());
    assert.equal(secondRefreshRead.status, 200);
    const refreshCalls = (await readCalls()).filter(call => call.grantType === "refresh_token");
    assert.equal(refreshCalls.length, refreshCallsBefore + 1);
    assert.equal(refreshCalls.at(-1).refreshTokenPresent, true);
    const rotatedAccount = await storedShopifyAccount();
    assert.equal(decryptCredential(rotatedAccount.credential), "synthetic-shopify-access-rotated");
    assert.equal(decryptCredential(rotatedAccount.refreshCredential), "synthetic-shopify-refresh-rotated");
    const afterRefresh = await readDocument();
    assert.equal(afterRefresh.shared.authPromoClaims.some(item => item.id === "promo-shopify-refresh-keep" && item.code === "SHOPREFRESH"), true);
    assert.equal(afterRefresh.shared.heygenOAuthStates.some(item => item.stateHash === "shopify-refresh-heygen-keep"), true);
    assert.equal(afterRefresh.shared.billing.paidEmails.some(item => item.email === "shopify-refresh-paid@example.com" && item.active === true), true);
    assert.equal(afterRefresh.shared.billing.webhookEvents.some(item => item.id === "wh-shopify-refresh-keep"), true);
    assert.equal(afterRefresh.shared.billing.stripeEvents.some(item => item.id === "st-shopify-refresh-keep"), true);
    const secondRotate = await fetch(`${base}/api/shopify/store-context`, { headers: authHeaders });
    assert.equal(secondRotate.status, 200);
    assert.equal((await readCalls()).filter(call => call.grantType === "refresh_token").length, refreshCalls.length);

    const failState = await startShopify();
    const failCallback = await finishShopify("sh-refresh-fail", failState);
    assert.equal(failCallback.status, 200);
    const failAccountBefore = await storedShopifyAccount();
    assert.equal(decryptCredential(failAccountBefore.credential), "synthetic-shopify-access-refresh-fail");
    const failRead = await fetch(`${base}/api/shopify/store-context`, { headers: authHeaders });
    assert.equal(failRead.status, 200, await failRead.text());
    const failAccountAfter = await storedShopifyAccount();
    assert.equal(decryptCredential(failAccountAfter.credential), "synthetic-shopify-access-refresh-fail");
    assert.equal(decryptCredential(failAccountAfter.refreshCredential), "synthetic-shopify-refresh-fail");
    assert.equal(failAccountAfter.status, "connected");

    const legacyState = await startShopify();
    const legacyCallback = await finishShopify("sh-ok", legacyState);
    assert.equal(legacyCallback.status, 200);
    const refreshBeforeLegacy = (await readCalls()).filter(call => call.grantType === "refresh_token").length;
    const legacyRead = await fetch(`${base}/api/shopify/store-context`, { headers: authHeaders });
    assert.equal(legacyRead.status, 200);
    assert.equal((await readCalls()).filter(call => call.grantType === "refresh_token").length, refreshBeforeLegacy);
    const legacyAccount = await storedShopifyAccount();
    assert.equal(decryptCredential(legacyAccount.credential), ACCESS_TOKEN);
    assert.equal(legacyAccount.refreshCredential, null);

    assert.equal((await readCalls()).some(call => call.blocked), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
