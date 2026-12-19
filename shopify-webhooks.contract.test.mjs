// Shopify mandatory compliance webhook checks. Runs the real Social Cues server
// with a fake Shopify Admin API. Does not call Shopify or any other outside service.
// Run from the repository root: node --test shopify-webhooks.contract.test.mjs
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
const ENCRYPTION_KEY = "shopify-webhook-test-encryption-key";
const SESSION_SECRET = "shopify-webhook-test-session-secret";
const CLIENT_ID = "a".repeat(32);
const CLIENT_SECRET = `shpss_${"b".repeat(32)}`;
const ACCESS_TOKEN = "synthetic-shopify-webhook-access";
const SHOP = "social-cues-webhook.myshopify.com";
const OTHER_SHOP = "unrelated-store.myshopify.com";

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
  return walkRecords(document, value => value.platform === "shopify" && value.oauthProvider === "shopify" && (value.providerAccountId || value.status));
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

function webhookHmac(rawBody, secret = CLIENT_SECRET) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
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
      // The listener is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start\n${output()}`);
}

test("Shopify webhook source verifies the raw body HMAC and stays on the signed-post allowlist", () => {
  assert.match(serverSource, /\/api\/shopify\/webhooks/);
  assert.match(serverSource, /x-shopify-hmac-sha256/);
  assert.match(serverSource, /crypto\.timingSafeEqual/);
  assert.match(serverSource, /digest\("base64"\)/);
  assert.match(serverSource, /customers\/data_request/);
  assert.match(serverSource, /customers\/redact/);
  assert.match(serverSource, /shop\/redact/);
  assert.match(serverSource, /app\/uninstalled/);
  const allowlist = serverSource.slice(serverSource.indexOf("const externalSignedPostPaths"), serverSource.indexOf("const anonymousApiGetPaths"));
  assert.match(allowlist, /\/api\/shopify\/webhooks/);
});

test("Shopify compliance webhooks reject bad HMAC and disconnect only the matching shop", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "shopify-webhooks-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const shop = ${JSON.stringify(SHOP)};
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== shop && !target.hostname.endsWith(".myshopify.com")) {
      throw new Error("External HTTP request blocked");
    }
    if (target.pathname === "/admin/oauth/access_token") {
      return new Response(JSON.stringify({
        access_token: ${JSON.stringify(ACCESS_TOKEN)},
        scope: "read_products,read_marketing_events,write_marketing_events",
        expires_in: 3600,
        refresh_token: "synthetic-shopify-webhook-refresh",
        refresh_token_expires_in: 7776000
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (target.pathname.endsWith("/graphql.json")) {
      return new Response(JSON.stringify({ data: { shop: { id: "gid://shopify/Shop/11", name: "Webhook Shop", myshopifyDomain: target.hostname } } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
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
      SOCIAL_CUES_DATA_DIR: dataDir
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });

  async function readDocument() {
    return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
  }

  async function postWebhook({ topic, shop = SHOP, payload, hmac = "", omitHmac = false, secret = CLIENT_SECRET } = {}) {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const headers = {
      "Content-Type": "application/json",
      "X-Shopify-Topic": topic,
      "X-Shopify-Shop-Domain": shop
    };
    if (!omitHmac) headers["X-Shopify-Hmac-Sha256"] = hmac || webhookHmac(raw, secret);
    return fetch(`${base}/api/shopify/webhooks`, { method: "POST", headers, body: raw });
  }

  try {
    await waitForServer(base, child, () => output.text);
    const missing = await postWebhook({
      topic: "app/uninstalled",
      payload: { shop_domain: SHOP },
      omitHmac: true
    });
    assert.equal(missing.status, 401);
    const invalid = await postWebhook({
      topic: "customers/redact",
      payload: { shop_domain: SHOP, customer: { id: 1 } },
      hmac: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
    });
    assert.equal(invalid.status, 401);
    const wrongSecret = await postWebhook({
      topic: "shop/redact",
      payload: { shop_domain: SHOP },
      secret: `shpss_${"c".repeat(32)}`
    });
    assert.equal(wrongSecret.status, 401);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Shopify Webhook Owner",
        email: `barton.cory.m+shopify-webhook-${Date.now()}@gmail.com`,
        password: "shopify-webhook-password-2026",
        workspaceName: "Shopify Webhook Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const authHeaders = { Authorization: `Bearer ${signupBody.session.token}` };
    const start = await fetch(`${base}/api/oauth/shopify/start?shop=${encodeURIComponent(SHOP)}`, { redirect: "manual", headers: authHeaders });
    assert.equal(start.status, 302);
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const callbackParams = new URLSearchParams({ code: "webhook-ok", shop: SHOP, state, timestamp: "1786834800" });
    callbackParams.set("hmac", shopifyHmac(callbackParams));
    const callback = await fetch(`${base}/api/oauth/shopify/callback?${callbackParams.toString()}`, { headers: authHeaders });
    assert.equal(callback.status, 200, await callback.text());
    const connected = shopifyAccounts(await readDocument()).find(account => account.providerAccountId === SHOP);
    assert.equal(connected?.status, "connected");
    assert.equal(decryptCredential(connected.credential), ACCESS_TOKEN);

    const before = await readDocument();
    before.shared = before.shared || {};
    before.shared.authPromoClaims = [{ id: "promo-shopify-webhook-keep", code: "SHOPWEBHOOK", email: "webhook@example.com" }];
    before.shared.heygenOAuthStates = Array.isArray(before.shared.heygenOAuthStates) ? before.shared.heygenOAuthStates : [];
    before.shared.heygenOAuthStates.push({
      provider: "heygen",
      stateHash: "shopify-webhook-heygen-keep",
      actorId: "other-user",
      expiresAt: Date.now() + 10 * 60 * 1000
    });
    before.shared.billing = before.shared.billing || {};
    before.shared.billing.paidEmails = [{ email: "shopify-webhook-paid@example.com", active: true }];
    before.shared.billing.webhookEvents = [{ id: "wh-shopify-webhook-keep" }];
    before.shared.billing.stripeEvents = [{ id: "st-shopify-webhook-keep" }];
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(before));
    const heygenBefore = "shopify-webhook-heygen-keep";
    const usersBefore = JSON.stringify((before.shared?.authUsers || before.authUsers || []).map(user => user.id));
    function assertSharedRegistryKept(document) {
      assert.equal((document.shared?.authPromoClaims || []).some(item => item.id === "promo-shopify-webhook-keep" && item.code === "SHOPWEBHOOK"), true);
      assert.equal((document.shared?.heygenOAuthStates || []).some(item => item.stateHash === heygenBefore), true);
      assert.equal((document.shared?.billing?.paidEmails || []).some(item => item.email === "shopify-webhook-paid@example.com" && item.active === true), true);
      assert.equal((document.shared?.billing?.webhookEvents || []).some(item => item.id === "wh-shopify-webhook-keep"), true);
      assert.equal((document.shared?.billing?.stripeEvents || []).some(item => item.id === "st-shopify-webhook-keep"), true);
    }

    const dataRequest = await postWebhook({
      topic: "customers/data_request",
      payload: {
        shop_id: 11,
        shop_domain: SHOP,
        customer: { id: 191167, email: "john@example.com", phone: "555-625-1199" },
        orders_requested: [299938],
        data_request: { id: 9999 }
      }
    });
    const dataRequestBody = await dataRequest.json();
    assert.equal(dataRequest.status, 200, JSON.stringify(dataRequestBody));
    assert.equal(dataRequestBody.storedCustomerData, false);
    assert.equal(JSON.stringify(dataRequestBody).includes("john@example.com"), false);

    const redact = await postWebhook({
      topic: "customers/redact",
      payload: { shop_domain: SHOP, customer: { id: 191167, email: "john@example.com" }, orders_to_redact: [299938] }
    });
    assert.equal(redact.status, 200);
    const stillConnected = shopifyAccounts(await readDocument()).find(account => account.providerAccountId === SHOP);
    assert.equal(stillConnected?.status, "connected");
    assert.equal(decryptCredential(stillConnected.credential), ACCESS_TOKEN);

    const otherShop = await postWebhook({
      topic: "app/uninstalled",
      shop: OTHER_SHOP,
      payload: { shop_domain: OTHER_SHOP }
    });
    assert.equal(otherShop.status, 200);
    const afterOther = shopifyAccounts(await readDocument()).find(account => account.providerAccountId === SHOP);
    assert.equal(afterOther?.status, "connected");

    const uninstall = await postWebhook({
      topic: "app/uninstalled",
      payload: { shop_domain: SHOP }
    });
    const uninstallBody = await uninstall.json();
    assert.equal(uninstall.status, 200, JSON.stringify(uninstallBody));
    assert.equal(uninstallBody.disconnected >= 1, true);
    const disconnected = shopifyAccounts(await readDocument()).find(account => account.handle === SHOP || account.name === SHOP || account.providerAccountId === SHOP || account.status === "not connected");
    const remaining = shopifyAccounts(await readDocument());
    assert.equal(remaining.some(account => account.credential && decryptCredential(account.credential) === ACCESS_TOKEN), false);
    assert.equal(remaining.some(account => account.status === "connected" && account.providerAccountId === SHOP), false);
    const afterUninstall = await readDocument();
    assertSharedRegistryKept(afterUninstall);
    assert.equal(JSON.stringify((afterUninstall.shared?.authUsers || afterUninstall.authUsers || []).map(user => user.id)), usersBefore);
    assert.equal(JSON.stringify(afterUninstall).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(afterUninstall).includes(CLIENT_SECRET), false);

    const reconnectStart = await fetch(`${base}/api/oauth/shopify/start?shop=${encodeURIComponent(SHOP)}`, { redirect: "manual", headers: authHeaders });
    const reconnectState = new URL(reconnectStart.headers.get("location")).searchParams.get("state");
    const reconnectParams = new URLSearchParams({ code: "webhook-ok", shop: SHOP, state: reconnectState, timestamp: "1786834800" });
    reconnectParams.set("hmac", shopifyHmac(reconnectParams));
    const reconnect = await fetch(`${base}/api/oauth/shopify/callback?${reconnectParams.toString()}`, { headers: authHeaders });
    assert.equal(reconnect.status, 200, await reconnect.text());

    const shopRedact = await postWebhook({
      topic: "shop/redact",
      payload: { shop_id: 11, shop_domain: SHOP }
    });
    assert.equal(shopRedact.status, 200);
    const afterRedact = shopifyAccounts(await readDocument());
    assert.equal(afterRedact.some(account => account.credential && decryptCredential(account.credential) === ACCESS_TOKEN), false);
    const afterRedactDoc = await readDocument();
    assertSharedRegistryKept(afterRedactDoc);
    assert.equal(child.exitCode, null, output.text);
    void disconnected;
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
