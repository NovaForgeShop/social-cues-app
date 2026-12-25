// WooCommerce 1-click store auth checks. Runs the real Social Cues server with a fake store.
// Run from the repository root: node --test woocommerce-oauth.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const ENCRYPTION_KEY = "woocommerce-oauth-test-encryption-key";
const SESSION_SECRET = "woocommerce-oauth-test-session-secret";
const STORE_HOST = "wordpress.org";
const INTERCEPTED_DNS_HREF = new URL("./test-support/intercepted-dns.mjs", import.meta.url).href;
const STORE_URL = `https://${STORE_HOST}`;
const CONSUMER_KEY = "ck_socialcueswoocommercekey01";
const CONSUMER_SECRET = "cs_socialcueswoocommercesecret01";
const OTHER_KEY = "ck_socialcueswoocommercekey02";
const OTHER_SECRET = "cs_socialcueswoocommercesecret02";

function decryptCredential(record, keyMaterial = ENCRYPTION_KEY) {
  const key = crypto.createHash("sha256").update(keyMaterial).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(record.tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(record.value, "base64url")),
    decipher.final()
  ]).toString("utf8");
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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR"].includes(name)) {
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
      // still starting
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start\n${output()}`);
}

function woocommerceAccounts(document) {
  const found = [];
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (value.platform === "woocommerce" && value.oauthProvider === "woocommerce") found.push(value);
    for (const child of Object.values(value)) walk(child);
  };
  walk(document);
  return found;
}

function assertNoSecrets(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(text.includes(CONSUMER_KEY), false, `${label} leaked consumer key`);
  assert.equal(text.includes(CONSUMER_SECRET), false, `${label} leaked consumer secret`);
  assert.equal(text.includes(OTHER_KEY), false, `${label} leaked other consumer key`);
  assert.equal(text.includes(OTHER_SECRET), false, `${label} leaked other consumer secret`);
}

async function writeStoreGuard(guardPath) {
  await writeFile(guardPath, `
import ${JSON.stringify(INTERCEPTED_DNS_HREF)};
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function authorized(init = {}) {
  const headers = init.headers || {};
  const value = String(typeof headers.get === "function" ? (headers.get("Authorization") || "") : (headers.Authorization || headers.authorization || ""));
  const encoded = value.replace(/^Basic\\s+/i, "");
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  return decoded === "${CONSUMER_KEY}:${CONSUMER_SECRET}" || decoded === "${OTHER_KEY}:${OTHER_SECRET}";
}
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname === "${STORE_HOST}" && target.pathname === "/wp-json/wc/v3/system_status") {
      if (!authorized(init)) return jsonResponse({ code: "woocommerce_rest_cannot_view" }, 401);
      return jsonResponse({ environment: { home_url: "${STORE_URL}", version: "9.0.0", wp_version: "6.6.0" } });
    }
    if (target.hostname === "${STORE_HOST}" && target.pathname === "/wp-json/wc/v3/products") {
      if (!authorized(init)) return jsonResponse({ code: "woocommerce_rest_cannot_view" }, 401);
      return jsonResponse([{ id: 11, name: "Social Cues Tee", slug: "social-cues-tee", status: "publish", price: "24.00", sku: "SC-TEE" }]);
    }
    if (target.hostname === "${STORE_HOST}" && target.pathname === "/wp-json/wc/v3/orders") {
      if (!authorized(init)) return jsonResponse({ code: "woocommerce_rest_cannot_view" }, 401);
      return jsonResponse([{ id: 21, number: "21", status: "processing", currency: "USD", total: "24.00", line_items: [{ id: 1 }] }]);
    }
    throw new Error("External HTTP request blocked");
  }
  return originalFetch(input, init);
};
`);
}

test("WooCommerce start, SSRF rejection, callback, replay, and commerce reads stay on the fake store", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "woocommerce-oauth-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeStoreGuard(guardPath);
  const output = { text: "" };
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });

  async function readDocument() {
    return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
  }

  try {
    await waitForServer(base, child, () => output.text);
    const signedOutStart = await fetch(`${base}/api/oauth/woocommerce/start?store=${encodeURIComponent(STORE_URL)}`, { redirect: "manual" });
    assert.equal(signedOutStart.status, 401);
    const signedOutPost = await fetch(`${base}/api/oauth/woocommerce/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ storeUrl: STORE_URL })
    });
    assert.equal(signedOutPost.status, 401);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "WooCommerce Owner",
        email: `barton.cory.m+woocommerce-oauth-${Date.now()}@gmail.com`,
        password: "woocommerce-oauth-password-2026",
        workspaceName: "WooCommerce OAuth Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const authHeaders = { Authorization: `Bearer ${signupBody.session?.token || ""}`, "Content-Type": "application/json" };

    for (const bad of [
      "http://wordpress.org",
      "https://127.0.0.1",
      "https://localhost",
      "https://169.254.169.254",
      "https://10.1.2.3",
      "https://192.168.0.20",
      "https://[::1]",
      "https://[fe80::1]",
      "https://user:pass@wordpress.org"
    ]) {
      const rejected = await fetch(`${base}/api/oauth/connect-url?provider=woocommerce&store=${encodeURIComponent(bad)}`, { headers: authHeaders });
      const rejectedBody = await rejected.json();
      assert.equal(rejected.ok, false, `${bad} ${JSON.stringify(rejectedBody)}`);
    }

    const started = await fetch(`${base}/api/oauth/woocommerce/start?store=${encodeURIComponent("wordpress.org")}`, {
      redirect: "manual",
      headers: authHeaders
    });
    assert.equal(started.status, 302, await started.text());
    const location = new URL(started.headers.get("location"));
    assert.equal(location.origin, STORE_URL);
    assert.equal(location.pathname, "/wc-auth/v1/authorize");
    assert.equal(location.searchParams.get("app_name"), "Social Cues");
    assert.equal(location.searchParams.get("scope"), "read");
    const userIdToken = location.searchParams.get("user_id");
    assert.match(userIdToken, /^wc-/);
    assert.equal(userIdToken.includes(signupBody.user?.id || "missing-user"), false);
    const returnUrl = new URL(location.searchParams.get("return_url"));
    assert.equal(returnUrl.pathname, "/api/oauth/woocommerce/return");
    const returnToken = returnUrl.searchParams.get("state");
    assert.match(returnToken, /^wcr-/);
    assert.equal(location.searchParams.get("callback_url"), "https://socialcuesapp.com/api/oauth/woocommerce/callback");

    const document = await readDocument();
    const pending = document.shared?.woocommerceOAuthStates || document.woocommerceOAuthStates || [];
    assert.equal(pending.length >= 1, true);
    assert.equal(pending.at(-1).storeUrl, STORE_URL);
    assert.equal(pending.at(-1).userIdToken, userIdToken);

    const invalid = await fetch(`${base}/api/oauth/woocommerce/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key_id: 1,
        user_id: "wc-not-a-real-token",
        consumer_key: CONSUMER_KEY,
        consumer_secret: CONSUMER_SECRET,
        key_permissions: "read"
      })
    });
    assert.equal([400, 401].includes(invalid.status), true, await invalid.text());

    const callback = await fetch(`${base}/api/oauth/woocommerce/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key_id: 7,
        user_id: userIdToken,
        consumer_key: CONSUMER_KEY,
        consumer_secret: CONSUMER_SECRET,
        key_permissions: "read"
      })
    });
    const callbackBody = await callback.json();
    assert.equal(callback.status, 200, JSON.stringify(callbackBody) + output.text);
    assert.equal(callbackBody.connected, true);
    assertNoSecrets(callbackBody, "callback");

    const replay = await fetch(`${base}/api/oauth/woocommerce/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key_id: 7,
        user_id: userIdToken,
        consumer_key: CONSUMER_KEY,
        consumer_secret: CONSUMER_SECRET,
        key_permissions: "read"
      })
    });
    assert.equal([400, 401].includes(replay.status), true, await replay.text());

    const stored = woocommerceAccounts(await readDocument()).at(-1);
    assert.equal(stored.providerAccountId, STORE_URL);
    assert.equal(decryptCredential(stored.credential), CONSUMER_KEY);
    assert.equal(decryptCredential(stored.refreshCredential), CONSUMER_SECRET);
    assertNoSecrets(await readDocument(), "stored document");

    const returned = await fetch(`${base}/api/oauth/woocommerce/return?state=${encodeURIComponent(returnToken)}&success=1`, {
      redirect: "manual",
      headers: authHeaders
    });
    const returnText = await returned.text();
    assert.equal(returned.status, 200, returnText);
    assert.match(returnText, /WooCommerce connected/);
    assertNoSecrets(returnText, "return");

    const publicModel = await fetch(`${base}/api/model`, { headers: authHeaders });
    const publicBody = await publicModel.json();
    assert.equal(publicBody.woocommerceOAuthStates, undefined);
    assert.equal(publicBody.woocommerceCredentials, undefined);
    assertNoSecrets(publicBody, "public model");

    const products = await fetch(`${base}/api/woocommerce/products`, { headers: authHeaders });
    const productsBody = await products.json();
    assert.equal(products.status, 200, JSON.stringify(productsBody) + output.text);
    assert.equal(productsBody.products?.[0]?.name, "Social Cues Tee");
    assertNoSecrets(productsBody, "products");

    const orders = await fetch(`${base}/api/woocommerce/orders`, { headers: authHeaders });
    const ordersBody = await orders.json();
    assert.equal(orders.status, 200, JSON.stringify(ordersBody) + output.text);
    assert.equal(ordersBody.orders?.[0]?.id, 21);
    assertNoSecrets(ordersBody, "orders");

    const status = await fetch(`${base}/api/oauth/woocommerce/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.connected, true);
    assertNoSecrets(statusBody, "status");

    const signedOutProducts = await fetch(`${base}/api/woocommerce/products`);
    assert.equal(signedOutProducts.status, 401);
    const signedOutDisconnect = await fetch(`${base}/api/woocommerce/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(signedOutDisconnect.status, 401);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

function createHostedMock(apiKey) {
  const mockState = { authUsers: new Map(), accessTokens: new Map(), tables: new Map() };
  const mock = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    const send = (status, value) => {
      const text = value === null ? "" : JSON.stringify(value);
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
      res.end(text);
    };
    const tableRows = table => {
      if (!mockState.tables.has(table)) mockState.tables.set(table, []);
      return mockState.tables.get(table);
    };
    const matches = (row, field, expression) => {
      if (expression.startsWith("eq.")) return String(row?.[field] ?? "") === expression.slice(3);
      if (expression.startsWith("in.(") && expression.endsWith(")")) {
        return expression.slice(4, -1).split(",").map(item => item.replace(/^"|"$/g, "")).includes(String(row?.[field] ?? ""));
      }
      return true;
    };
    if (req.headers.apikey !== apiKey) return send(401, { message: "key" });
    if (url.pathname === "/auth/v1/signup" && req.method === "POST") {
      const user = {
        id: crypto.randomUUID(),
        email: String(body.email || "").toLowerCase(),
        password: String(body.password || ""),
        accessToken: `hosted-${crypto.randomBytes(8).toString("hex")}`
      };
      mockState.authUsers.set(user.email, user);
      mockState.accessTokens.set(user.accessToken, user.id);
      return send(200, { access_token: user.accessToken, refresh_token: "r", expires_in: 3600, token_type: "bearer", user: { id: user.id, email: user.email, email_confirmed_at: new Date().toISOString(), user_metadata: { name: "Owner" } } });
    }
    if (url.pathname === "/auth/v1/user") {
      const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const user = [...mockState.authUsers.values()].find(item => item.id === mockState.accessTokens.get(token));
      if (!user) return send(401, { message: "no" });
      return send(200, { id: user.id, email: user.email, email_confirmed_at: new Date().toISOString(), user_metadata: { name: "Owner" } });
    }
    if (url.pathname === "/rest/v1/rpc/social_cues_claim_auth_rate_limit") return send(200, [{ allowed: true, remaining: 20, retry_after_seconds: 0 }]);
    if (url.pathname.startsWith("/rest/v1/")) {
      const table = url.pathname.slice("/rest/v1/".length).split("/")[0];
      const rows = tableRows(table);
      const filtered = rows.filter(row => {
        for (const [field, expression] of url.searchParams.entries()) {
          if (["select", "order", "limit", "offset", "on_conflict"].includes(field)) continue;
          if (!matches(row, field, expression)) return false;
        }
        return true;
      });
      if (req.method === "GET") return send(200, filtered);
      if (req.method === "POST") {
        const incoming = Array.isArray(body) ? body : [body];
        const saved = [];
        for (const value of incoming) {
          const conflict = (url.searchParams.get("on_conflict") || (table === "app_state" ? "id" : table === "workspace_models" ? "workspace_id" : "id")).split(",");
          const index = rows.findIndex(row => conflict.every(key => String(row?.[key.trim()] ?? "") === String(value?.[key.trim()] ?? "")));
          const next = { ...value, id: value.id || crypto.randomUUID() };
          if (index >= 0) rows[index] = { ...rows[index], ...next };
          else rows.push(next);
          saved.push(index >= 0 ? rows[index] : next);
        }
        return send(201, saved);
      }
      if (req.method === "PATCH") return send(200, filtered);
      if (req.method === "DELETE") {
        mockState.tables.set(table, rows.filter(row => !filtered.includes(row)));
        return send(204, null);
      }
    }
    return send(404, { message: "missing" });
  });
  return { mock, mockState };
}

async function connectHostedStore({ base, authHeaders, mockState, key, secret }) {
  const started = await fetch(`${base}/api/oauth/woocommerce/start?store=${encodeURIComponent(STORE_URL)}`, {
    redirect: "manual",
    headers: authHeaders
  });
  assert.equal(started.status, 302, await started.text());
  const location = new URL(started.headers.get("location"));
  const userIdToken = location.searchParams.get("user_id");
  const returnToken = new URL(location.searchParams.get("return_url")).searchParams.get("state");
  const callback = await fetch(`${base}/api/oauth/woocommerce/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://wordpress.org" },
    body: JSON.stringify({
      key_id: 9,
      user_id: userIdToken,
      consumer_key: key,
      consumer_secret: secret,
      key_permissions: "read"
    })
  });
  const callbackBody = await callback.json();
  assert.equal(callback.status, 200, JSON.stringify(callbackBody));
  const returned = await fetch(`${base}/api/oauth/woocommerce/return?state=${encodeURIComponent(returnToken)}&success=1`, {
    headers: authHeaders
  });
  assert.equal(returned.status, 200, await returned.text());
  return { userIdToken, returnToken, registry: (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {} };
}

test("hosted WooCommerce lifecycle survives model save, live reads, disconnect, and workspace isolation", async () => {
  const apiKey = "woocommerce-hosted-e2e-key";
  const { mock, mockState } = createHostedMock(apiKey);
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "woocommerce-hosted-e2e-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeStoreGuard(guardPath);
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SUPABASE_URL: mockBase,
      SUPABASE_ANON_KEY: apiKey,
      SUPABASE_SECRET_KEY: apiKey,
      SUPABASE_ENABLED: "true",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      SOCIAL_CUES_DATA_DIR: dataDir,
      SOCIAL_CUES_PROMO_CODES: "[]",
      SENTRY_DSN: "",
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+woocommerce-hosted-e2e@gmail.com,barton.cory.m+woocommerce-hosted-e2e-b@gmail.com"
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const output = { text: "" };
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const originHeaders = { Origin: "https://socialcuesapp.com" };
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "WooCommerce Hosted E2E",
        email: "barton.cory.m+woocommerce-hosted-e2e@gmail.com",
        password: "woocommerce-hosted-e2e-password-2026",
        workspaceName: "WooCommerce Hosted E2E",
        device: { deviceId: "woocommerce-hosted-e2e-device" }
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const token = signupBody.session?.token || [...mockState.accessTokens.keys()][0];
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };

    const csrf = await fetch(`${base}/api/oauth/woocommerce/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ storeUrl: STORE_URL })
    });
    assert.equal(csrf.status, 403, await csrf.text());

    await connectHostedStore({ base, authHeaders, mockState, key: CONSUMER_KEY, secret: CONSUMER_SECRET });

    const status = await fetch(`${base}/api/oauth/woocommerce/status`, { headers: authHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200, JSON.stringify(statusBody) + output.text);
    assert.equal(statusBody.connected, true);
    assertNoSecrets(statusBody, "hosted status");

    const loaded = await fetch(`${base}/api/model`, { headers: authHeaders });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + output.text);
    assert.equal(loadedBody.woocommerceOAuthStates, undefined);
    assert.equal(loadedBody.woocommerceCredentials, undefined);
    assertNoSecrets(loadedBody, "hosted model");

    const registryBefore = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    registryBefore.woocommerceOAuthStates = [{ provider: "woocommerce", userIdToken: "keep-woocommerce", expiresAt: new Date(Date.now() + 60000).toISOString() }];
    registryBefore.heygenOAuthStates = [{ provider: "heygen", stateHash: "keep-heygen" }];
    registryBefore.opusclipOAuthClient = { clientId: "keep-opusclip-client" };
    registryBefore.blueskyDpopKeys = { keep: { alg: "aes-256-gcm" } };
    registryBefore.mastodonOAuthClients = { "https://mastodon.social": { clientId: "keep-mastodon" } };
    registryBefore.commentToDmRuntime = { keep: true };
    const keptCredentials = structuredClone(registryBefore.woocommerceCredentials || {});

    const forged = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...loadedBody,
        woocommerceOAuthStates: [{ userIdToken: "forged" }],
        woocommerceCredentials: { forged: { consumerKey: CONSUMER_KEY, consumerSecret: CONSUMER_SECRET } },
        blueskyDpopKeys: { forged: true },
        mastodonOAuthClients: { forged: true },
        heygenOAuthStates: [{ stateHash: "forged" }],
        opusclipOAuthClient: { clientId: "forged" },
        commentToDmRuntime: { wiped: true },
        xUsage: { posts: 0 }
      })
    });
    const forgedBody = await forged.json();
    assert.equal(forged.status, 200, JSON.stringify(forgedBody) + output.text);
    assertNoSecrets(forgedBody, "forged save");
    const persisted = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    assert.equal(persisted.woocommerceOAuthStates?.[0]?.userIdToken, "keep-woocommerce");
    assert.deepEqual(persisted.woocommerceCredentials, keptCredentials);
    assert.equal(persisted.heygenOAuthStates?.[0]?.stateHash, "keep-heygen");
    assert.equal(persisted.opusclipOAuthClient?.clientId, "keep-opusclip-client");
    assert.equal(JSON.stringify(persisted).includes("forged"), false);
    assert.equal(JSON.stringify(persisted.woocommerceCredentials || {}).includes(CONSUMER_KEY), false);

    const products = await fetch(`${base}/api/woocommerce/products`, { headers: authHeaders });
    const productsBody = await products.json();
    assert.equal(products.status, 200, JSON.stringify(productsBody) + output.text);
    assert.equal(productsBody.products?.[0]?.sku, "SC-TEE");
    const orders = await fetch(`${base}/api/woocommerce/orders`, { headers: authHeaders });
    const ordersBody = await orders.json();
    assert.equal(orders.status, 200, JSON.stringify(ordersBody) + output.text);
    assert.equal(ordersBody.orders?.[0]?.total, "24.00");

    const snapshot = (mockState.tables.get("workspace_models") || [])[0]?.model || {};
    assertNoSecrets(snapshot, "workspace snapshot");
    assert.equal((mockState.tables.get("provider_tokens") || []).length >= 1, true);

    const secondSignup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...originHeaders },
      body: JSON.stringify({
        name: "WooCommerce Hosted E2E B",
        email: "barton.cory.m+woocommerce-hosted-e2e-b@gmail.com",
        password: "woocommerce-hosted-e2e-password-2026",
        workspaceName: "WooCommerce Hosted E2E B",
        device: { deviceId: "woocommerce-hosted-e2e-device-b" }
      })
    });
    const secondSignupBody = await secondSignup.json();
    assert.equal(secondSignup.status, 200, JSON.stringify(secondSignupBody) + output.text);
    const secondToken = secondSignupBody.session?.token || [...mockState.accessTokens.keys()].find(value => value !== token);
    const secondHeaders = { Authorization: `Bearer ${secondToken}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" };
    await connectHostedStore({ base, authHeaders: secondHeaders, mockState, key: OTHER_KEY, secret: OTHER_SECRET });
    const firstWorkspaceId = loadedBody.workspace?.id || signupBody.user?.id;
    const secondModel = await (await fetch(`${base}/api/model`, { headers: secondHeaders })).json();
    const secondWorkspaceId = secondModel.workspace?.id;
    assert.ok(firstWorkspaceId && secondWorkspaceId && firstWorkspaceId !== secondWorkspaceId);

    const disconnect = await fetch(`${base}/api/woocommerce/disconnect`, { method: "POST", headers: authHeaders, body: "{}" });
    assert.equal(disconnect.status, 200, JSON.stringify(await disconnect.json()) + output.text);
    const disconnectedStatus = await fetch(`${base}/api/oauth/woocommerce/status`, { headers: authHeaders });
    const disconnectedBody = await disconnectedStatus.json();
    assert.equal(disconnectedStatus.status, 200, JSON.stringify(disconnectedBody) + output.text);
    assert.equal(disconnectedBody.connected, false);
    const after = (mockState.tables.get("app_state") || []).find(row => row.id === "primary")?.model || {};
    const remainingKeys = Object.keys(after.woocommerceCredentials || {});
    assert.equal(remainingKeys.some(key => key.startsWith(`${firstWorkspaceId}:`)), false, JSON.stringify(remainingKeys));
    assert.equal(remainingKeys.some(key => key.startsWith(`${secondWorkspaceId}:`)), true, JSON.stringify(remainingKeys));
    const firstUserId = signupBody.user?.id || signupBody.session?.user?.id || firstWorkspaceId;
    assert.equal((mockState.tables.get("provider_tokens") || []).filter(row => row.user_id === firstUserId || row.workspace_id === firstWorkspaceId).length, 0);
    const secondStatus = await fetch(`${base}/api/oauth/woocommerce/status`, { headers: secondHeaders });
    const secondStatusBody = await secondStatus.json();
    assert.equal(secondStatusBody.connected, true, JSON.stringify(secondStatusBody) + output.text);
    const secondProducts = await fetch(`${base}/api/woocommerce/products`, { headers: secondHeaders });
    assert.equal(secondProducts.status, 200, await secondProducts.text());

    const accountsDisconnect = await fetch(`${base}/api/accounts/woocommerce`, {
      method: "POST",
      headers: secondHeaders,
      body: JSON.stringify({ disconnect: true, status: "not connected" })
    });
    assert.equal(accountsDisconnect.status, 200, await accountsDisconnect.text());
    const secondAfter = await fetch(`${base}/api/oauth/woocommerce/status`, { headers: secondHeaders });
    const secondAfterBody = await secondAfter.json();
    assert.equal(secondAfterBody.connected, false, JSON.stringify(secondAfterBody) + output.text);
  } finally {
    await stopChild(child);
    mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
