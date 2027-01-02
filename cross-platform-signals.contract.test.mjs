// Cross-platform audience signal contract: webhook comments, Bluesky/Mastodon
// notifications, live metrics, commerce digest, local persistence, and TikTok privacy.
// Run from the repository root: node --test cross-platform-signals.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildCommerceDigest,
  commerceCueMoves,
  commerceDigestIsFresh,
  finalizeCommerceDigestCollection,
  publicCommerceDigest
} from "./commerce-digest.mjs";
import {
  mapBlueskyNotifications,
  mapMastodonNotifications,
  mapMetaCommentToResponseEvent,
  mergeLocalResponseEvents,
  mergeProviderLiveMetrics,
  stripHtml,
  tiktokPrivacyChoice
} from "./audience-signal-helpers.mjs";
import {
  computeEvidenceHash,
  computeSignalScore,
  cueEngineOpenaiInput
} from "./audience-cue-engine.mjs";
import { generateBlueskyDpopKeyPair } from "./bluesky-oauth.mjs";
import { stripMastodonHtml } from "./mastodon-oauth.mjs";

const ENCRYPTION_KEY = "cross-platform-signals-encryption-key";
const SESSION_SECRET = "cross-platform-signals-session-secret";
const SIGNING_SECRET = "cross-platform-signals-webhook-secret";
const IG_USER_ID = "17841400000000991";
const PAGE_ID = "109876543210991";
const ACCESS_TOKEN = "synthetic-cross-platform-access-token";
const BLUESKY_DID = "did:plc:socialcuesignalacct1";
const MASTODON_ID = "10938475647382910";

function encryptCredential(value, keyMaterial = ENCRYPTION_KEY) {
  const key = crypto.createHash("sha256").update(keyMaterial).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return {
    alg: "aes-256-gcm",
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    value: encrypted.toString("base64url")
  };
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
    if (/^(?:META|FACEBOOK|INSTAGRAM|THREADS|X_|TWITTER|TIKTOK|PINTEREST|CANVA|SHOPIFY|ETSY|LINKEDIN|PATREON|TWITCH|GOOGLE|YOUTUBE|DISCORD|MANYCHAT|ELEVENLABS|REDDIT|OPENAI|STRIPE|SUPABASE|SENTRY|VERCEL|VAPID|RESEND|WEBHOOK)_/i.test(name)
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR"].includes(name)) {
      delete env[name];
    }
  }
  return { ...env, ...overrides };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 4000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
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

function signBody(raw) {
  return `sha256=${crypto.createHmac("sha256", SIGNING_SECRET).update(raw).digest("hex")}`;
}

async function startGraphMock() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    calls.push({ method: req.method, url: req.url });
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url.pathname.endsWith("/media")) {
      res.end(JSON.stringify({ data: [{ id: "media-1", username: "signalig", timestamp: new Date().toISOString() }] }));
      return;
    }
    if (url.pathname.endsWith("/comments")) {
      res.end(JSON.stringify({
        data: [{
          id: "ig-comment-live-1",
          text: "How much does the starter plan cost?",
          timestamp: new Date().toISOString(),
          username: "buyer",
          from: { id: "commenter-9", username: "buyer" }
        }]
      }));
      return;
    }
    if (url.pathname.endsWith("/insights")) {
      res.end(JSON.stringify({
        data: [
          { name: "reach", values: [{ value: 1200 }] },
          { name: "profile_views", total_value: { value: 88 } },
          { name: "page_follows", values: [{ value: 42 }] },
          { name: "page_post_engagements", values: [{ value: 17 }] }
        ]
      }));
      return;
    }
    if (url.pathname.endsWith("/feed")) {
      res.end(JSON.stringify({ data: [{ id: `${PAGE_ID}_1`, created_time: new Date().toISOString() }] }));
      return;
    }
    res.end(JSON.stringify({ id: IG_USER_ID, followers_count: 321, username: "signalig" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    calls,
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(done => server.close(done))
  };
}

async function startApp({ dataDir, graphBase }) {
  const port = await availablePort();
  const guardPath = path.join(dataDir, `guard-${port}.mjs`);
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (target.hostname === "bsky.social" && target.pathname === "/xrpc/app.bsky.notification.listNotifications") {
    return new Response(JSON.stringify({
      notifications: [
        { uri: "at://${BLUESKY_DID}/app.bsky.feed.post/reply1", cid: "cid-reply", reason: "reply", indexedAt: new Date().toISOString(), author: { did: "did:plc:fan1", handle: "fan.bsky.social", displayName: "Fan" }, record: { text: "Where is the checkout link?" } },
        { uri: "at://${BLUESKY_DID}/app.bsky.feed.post/like1", cid: "cid-like", reason: "like", indexedAt: new Date().toISOString(), author: { did: "did:plc:fan2", handle: "liker.bsky.social" }, record: { text: "" } },
        { uri: "at://${BLUESKY_DID}/app.bsky.feed.post/mention1", cid: "cid-mention", reason: "mention", indexedAt: new Date().toISOString(), author: { did: "did:plc:fan3", handle: "mention.bsky.social", displayName: "Mention" }, record: { text: "Loved the launch" } }
      ]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (target.hostname === "bsky.social" && target.pathname === "/xrpc/app.bsky.actor.getProfile") {
    return new Response(JSON.stringify({ did: "${BLUESKY_DID}", handle: "signals.bsky.social", followersCount: 77, postsCount: 12 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (target.hostname === "mastodon.social" && target.pathname === "/api/v1/notifications") {
    return new Response(JSON.stringify([
      { id: "mn-1", type: "mention", created_at: new Date().toISOString(), account: { id: "55", acct: "fan", display_name: "Fan" }, status: { id: "st-1", content: "<p>Need the <strong>price</strong>?</p>", in_reply_to_id: null } },
      { id: "mn-2", type: "favourite", created_at: new Date().toISOString(), account: { id: "56", acct: "liker" }, status: { id: "st-2", content: "<p>ignored</p>" } }
    ]), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (target.hostname === "open.tiktokapis.com" && target.pathname === "/v2/user/info/") {
    return new Response(JSON.stringify({ data: { user: { open_id: "tiktok-open-id-signals", display_name: "Signal TikTok" } } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (target.hostname === "open.tiktokapis.com" && target.pathname.includes("/v2/post/publish/")) {
    return new Response(JSON.stringify({ data: { publish_id: "tiktok-publish-signals" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (target.hostname === "mastodon.social" && target.pathname === "/api/v1/accounts/verify_credentials") {
    return new Response(JSON.stringify({ id: "${MASTODON_ID}", username: "signals", acct: "signals", followers_count: 19, statuses_count: 8 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (target.hostname === "woo-signals.example.test" && target.pathname === "/wp-json/wc/v3/orders") {
    return new Response(JSON.stringify([{
      id: 91,
      number: "91",
      status: "completed",
      currency: "USD",
      total: "55.00",
      date_created: new Date().toISOString(),
      line_items: [{ product_id: 21, name: "Reconnect Kit", quantity: 1, total: "55.00" }]
    }]), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    throw new Error("External HTTP request blocked: " + target.href);
  }
  return originalFetch(input, init);
};
`);
  const output = { text: "" };
  const child = spawn(process.execPath, [
    `--import=${pathToFileURL(fileURLToPath(new URL("./test-support/intercepted-dns.mjs", import.meta.url))).href}`,
    `--import=${pathToFileURL(guardPath).href}`,
    "server.mjs"
  ], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: "http://127.0.0.1:9",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      WEBHOOK_VERIFY_TOKEN: "cross-platform-verify",
      WEBHOOK_SIGNING_SECRET: SIGNING_SECRET,
      META_APP_ID: "cross-platform-meta-app",
      META_APP_SECRET: SIGNING_SECRET,
      INSTAGRAM_APP_ID: "cross-platform-ig-app",
      INSTAGRAM_APP_SECRET: SIGNING_SECRET,
      META_GRAPH_API_BASE_URL: graphBase,
      INSTAGRAM_GRAPH_API_BASE_URL: graphBase,
      TIKTOK_CLIENT_KEY: "cross-platform-tiktok-key",
      TIKTOK_CLIENT_SECRET: "cross-platform-tiktok-secret"
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const base = `http://127.0.0.1:${port}`;
  await waitForServer(base, child, () => output.text);
  return { base, child, output };
}

async function signup(base, email) {
  const response = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Signal Owner",
      email,
      password: "cross-platform-signals-password-1",
      workspaceName: "Signal Workspace"
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

function injectAccounts(document, session, extras = {}) {
  const workspaceId = session.workspace.id;
  const ownerUserId = session.user.id;
  const dpop = extras.dpop || generateBlueskyDpopKeyPair();
  const accounts = [
    {
      id: `acct-instagram-${IG_USER_ID}`,
      platform: "instagram",
      oauthProvider: "instagram",
      providerAccountId: IG_USER_ID,
      name: "Signal Instagram",
      handle: "@signalig",
      status: "connected",
      connectedAt: new Date().toISOString(),
      credential: encryptCredential(ACCESS_TOKEN),
      scopes: ["instagram_business_manage_comments", "instagram_business_manage_insights", "instagram_business_basic"],
      ownerUserId,
      workspaceId
    },
    {
      id: `acct-facebook-${PAGE_ID}`,
      platform: "facebook",
      oauthProvider: "meta",
      providerAccountId: PAGE_ID,
      name: "Signal Page",
      status: "connected",
      connectedAt: new Date().toISOString(),
      credential: encryptCredential(ACCESS_TOKEN),
      scopes: ["pages_read_user_content", "pages_read_engagement", "pages_show_list"],
      ownerUserId,
      workspaceId
    },
    {
      id: "acct-bluesky-signals",
      platform: "bluesky",
      oauthProvider: "bluesky",
      providerAccountId: BLUESKY_DID,
      pdsUrl: "https://bsky.social",
      name: "Signal Bluesky",
      handle: "@signals.bsky.social",
      status: "connected",
      connectedAt: new Date().toISOString(),
      credential: encryptCredential(ACCESS_TOKEN),
      dpopPrivateJwk: encryptCredential(JSON.stringify(dpop.privateJwk)),
      ownerUserId,
      workspaceId
    },
    {
      id: "acct-mastodon-signals",
      platform: "mastodon",
      oauthProvider: "mastodon",
      providerAccountId: MASTODON_ID,
      instanceOrigin: "https://mastodon.social",
      name: "Signal Mastodon",
      handle: "@signals",
      status: "connected",
      connectedAt: new Date().toISOString(),
      credential: encryptCredential(ACCESS_TOKEN),
      ownerUserId,
      workspaceId
    },
    {
      id: "acct-tiktok-signals",
      platform: "tiktok",
      oauthProvider: "tiktok",
      providerAccountId: "tiktok-open-id-signals",
      name: "Signal TikTok",
      status: "connected",
      connectedAt: new Date().toISOString(),
      credential: encryptCredential(ACCESS_TOKEN),
      refreshCredential: encryptCredential("synthetic-tiktok-refresh-token"),
      tokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      scopes: ["user.info.basic", "video.publish", "video.upload"],
      ownerUserId,
      workspaceId
    }
  ];
  const workspaceEntry = document.workspaces?.[workspaceId];
  if (workspaceEntry?.content) workspaceEntry.content.connectedAccounts = accounts;
  else document.connectedAccounts = accounts;
  document.shared = document.shared || {};
  document.shared.blueskyDpopKeys = {
    ...(document.shared.blueskyDpopKeys || {}),
    [`${workspaceId}:${BLUESKY_DID}`]: encryptCredential(JSON.stringify(dpop.privateJwk))
  };
  if (workspaceEntry?.content) {
    workspaceEntry.content.providerLiveMetrics = extras.providerLiveMetrics || workspaceEntry.content.providerLiveMetrics;
    workspaceEntry.content.commerceDigest = extras.commerceDigest || workspaceEntry.content.commerceDigest;
    workspaceEntry.content.responseEvents = extras.responseEvents || workspaceEntry.content.responseEvents;
  }
  return document;
}

async function readWorkspace(dataDir, workspaceId) {
  const document = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
  return document.workspaces?.[workspaceId]?.content || document;
}

function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

async function writeWorkspaceContent(dataDir, workspaceId, mutator) {
  const modelPath = path.join(dataDir, "model.json");
  const document = JSON.parse(await readFile(modelPath, "utf8"));
  const entry = document.workspaces[workspaceId];
  mutator(entry.content, document);
  const contentHash = createHash("sha256").update(canonicalJson(entry.content)).digest("hex");
  for (const receipt of Object.values(entry.receipts || {})) {
    if (receipt.revision === entry.revision) receipt.contentHash = contentHash;
  }
  await writeFile(modelPath, `${JSON.stringify(document)}\n`);
}

function staleCommerceDigest(observedAt) {
  return {
    windowDays: 7,
    stores: [{ platform: "woocommerce", currency: "USD", orders7d: 3, revenue7d: 120, prevOrders7d: 1, prevRevenue7d: 40 }],
    topProducts: [{ platform: "woocommerce", name: "Starter Kit", units: 3, revenue: 120 }],
    memberships: { activePatrons: 0, newPatrons7d: 0, cancelled7d: 0 },
    observedAt
  };
}

function connectedWooCommerceAccount(session) {
  return {
    id: "acct-woo-signals",
    platform: "woocommerce",
    oauthProvider: "woocommerce",
    providerAccountId: "https://woo-signals.example.test",
    storeUrl: "https://woo-signals.example.test",
    name: "Signal Woo",
    status: "connected",
    connectedAt: new Date().toISOString(),
    credential: encryptCredential("ck_signalswookey01"),
    refreshCredential: encryptCredential("cs_signalswoosecret01"),
    ownerUserId: session.user.id,
    workspaceId: session.workspace.id
  };
}

test("Bluesky and Mastodon notification mapping keeps reply/mention voice and strips HTML", () => {
  const bluesky = mapBlueskyNotifications({
    notifications: [
      { uri: "at://did:plc:owner/app.bsky.feed.post/1", reason: "reply", author: { did: "did:plc:fan", handle: "fan" }, record: { text: "Need a demo?" }, indexedAt: "2026-12-20T00:00:00.000Z" },
      { uri: "at://did:plc:owner/app.bsky.feed.post/2", reason: "like", author: { did: "did:plc:fan" }, record: { text: "" } },
      { uri: "at://did:plc:owner/app.bsky.feed.post/3", reason: "quote", author: { did: "did:plc:fan" }, record: { text: "Quoted this" } },
      { uri: "at://did:plc:owner/app.bsky.feed.post/4", reason: "mention", author: { did: "did:plc:fan4", handle: "mention.bsky.social" }, record: { text: "Hello there" } },
      { uri: "at://did:plc:owner/app.bsky.feed.post/5", reason: "reply", author: { did: "did:plc:owner" }, record: { text: "self" } }
    ]
  }, { ownerDid: "did:plc:owner" });
  assert.deepEqual(bluesky.events.map(item => item.eventType).sort(), ["mention", "quote", "reply"]);
  assert.equal(bluesky.engagement.likes, 1);
  assert.equal(bluesky.events.some(item => item.body === "self"), false);

  const mastodon = mapMastodonNotifications([
    { id: "1", type: "mention", account: { id: "9", acct: "fan" }, status: { id: "s1", content: "<p>Hello <em>there</em></p>" } },
    { id: "2", type: "reblog", account: { id: "8", acct: "booster" }, status: { id: "s2", content: "<p>boost</p>" } }
  ]);
  assert.equal(mastodon.length, 1);
  assert.equal(mastodon[0].body, "Hello there");
  assert.equal(stripHtml("<p>Price?</p>"), "Price?");
});

test("HTML strippers decode entities without restoring literal tags", () => {
  assert.equal(stripHtml("Tom &amp; Jerry &quot;sale&quot; &#39;now&#39;"), `Tom & Jerry "sale" 'now'`);
  assert.equal(stripMastodonHtml("Tom &amp; Jerry &quot;sale&quot; &#39;now&#39;"), `Tom & Jerry "sale" 'now'`);
  for (const payload of [
    "&lt;script&gt;alert(1)&lt;/script&gt;",
    "Hello &lt;img src=x onerror=alert(1)&gt; there",
    "&#60;script&#62;alert(1)&#60;/script&#62;",
    "&#x3c;iframe src=javascript:alert(1)&#x3e;",
    "<p>Need the &lt;script&gt;price&lt;/script&gt;?</p>"
  ]) {
    const stripped = stripHtml(payload);
    const mastodon = stripMastodonHtml(payload);
    assert.equal(stripped.includes("<"), false, stripped);
    assert.equal(stripped.includes(">"), false, stripped);
    assert.equal(/<\/?[a-z]/i.test(stripped), false, stripped);
    assert.equal(mastodon, stripped);
  }
  const encodedNotification = mapMastodonNotifications([
    { id: "enc-1", type: "mention", account: { id: "9", acct: "fan" }, status: { id: "s-enc", content: "<p>Need &lt;script&gt;alert(1)&lt;/script&gt; help?</p>" } }
  ]);
  assert.equal(encodedNotification[0].body.includes("<script"), false);
  assert.equal(encodedNotification[0].body.includes("<"), false);
});

test("commerce digest scrubs PII, uses a 7-day window, and builds top-product cues", () => {
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const digest = buildCommerceDigest({
    woocommerce: {
      orders: [
        {
          total: "40.00",
          currency: "USD",
          dateCreated: "2026-12-26T12:00:00.000Z",
          billing: { first_name: "Ada", email: "ada@example.com", address_1: "1 Main St" },
          lineItems: [{ productId: 11, name: "Starter Kit buyer@example.com", quantity: 2, total: "40.00" }]
        },
        {
          total: "10.00",
          currency: "USD",
          dateCreated: "2026-12-10T12:00:00.000Z",
          lineItems: [{ productId: 12, name: "Old Product", quantity: 1, total: "10.00" }]
        }
      ]
    },
    etsy: {
      receipts: [{
        grandtotal: { amount: 2500, divisor: 100, currency_code: "USD" },
        created_timestamp: Math.floor(Date.parse("2026-12-25T12:00:00.000Z") / 1000),
        name: "Pat Buyer",
        buyer_email: "pat@example.com",
        transactions: [{ title: "Linen Tote", quantity: 1, price: { amount: 2500, divisor: 100 } }]
      }]
    },
    patreon: {
      campaigns: [{ patron_count: 14, creator_name: "Hidden Creator" }],
      members: [
        { patron_status: "active_patron", pledge_relationship_start: "2026-12-24T00:00:00.000Z", full_name: "Pat Member" },
        { patron_status: "former_patron", last_charge_date: "2026-12-23T00:00:00.000Z", full_name: "Former Member" }
      ]
    },
    shopify: { products: [{ title: "Catalog Hoodie" }] }
  }, { now });

  const encoded = JSON.stringify(digest);
  assert.equal(digest.windowDays, 7);
  assert.equal(encoded.includes("ada@example.com"), false);
  assert.equal(encoded.includes("Ada"), false);
  assert.equal(encoded.includes("1 Main St"), false);
  assert.equal(encoded.includes("pat@example.com"), false);
  assert.equal(encoded.includes("Pat Member"), false);
  assert.equal(encoded.includes("Former Member"), false);
  assert.equal(digest.stores.find(store => store.platform === "woocommerce").orders7d, 1);
  assert.equal(digest.stores.find(store => store.platform === "shopify").catalogOnly, true);
  assert.equal(digest.topProducts[0].name.includes("[email]") || digest.topProducts.some(item => item.name === "Starter Kit [email]"), true);
  assert.ok(encoded.length < 1200 * 4);
  const moves = commerceCueMoves(digest, { audienceQuestions: ["How much does the starter plan cost?"] });
  assert.equal(moves[0].actionType, "compose_post");
  assert.equal(moves[1].actionType, "setup_comment_to_dm");
  const scored = computeSignalScore({
    accounts: [{ platform: "instagram", status: "connected" }],
    metrics: [],
    events: [{ provider: "instagram", status: "unread", body: "How much does the starter plan cost?", observedAt: "2026-12-26T00:00:00.000Z" }],
    commerceDigest: digest,
    now
  });
  assert.equal(Object.keys(scored.pillars).join(","), "platforms,metrics,responses,responsiveness");
  assert.equal(scored.pillars.platforms.max + scored.pillars.metrics.max + scored.pillars.responses.max + scored.pillars.responsiveness.max, 100);
  const hash = computeEvidenceHash({ profile: {}, liveMetrics: [], digest: scored.digest, commerceDigest: digest });
  const hashWithout = computeEvidenceHash({ profile: {}, liveMetrics: [], digest: scored.digest });
  assert.notEqual(hash, hashWithout);
  const openaiInput = cueEngineOpenaiInput({ commerceDigest: digest, digest: scored.digest, signal: scored });
  assert.equal(JSON.stringify(openaiInput).includes("ada@example.com"), false);
  assert.equal(publicCommerceDigest(digest).topProducts.length > 0, true);
});

test("commerce digest excludes cancelled and refunded WooCommerce and Etsy sales", () => {
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const digest = buildCommerceDigest({
    woocommerce: {
      orders: [
        {
          status: "completed",
          total: "40.00",
          currency: "USD",
          dateCreated: "2026-12-26T12:00:00.000Z",
          lineItems: [{ productId: 11, name: "Starter Kit", quantity: 2, total: "40.00" }]
        },
        {
          status: "cancelled",
          total: "90.00",
          currency: "USD",
          dateCreated: "2026-12-26T13:00:00.000Z",
          lineItems: [{ productId: 13, name: "Cancelled Hoodie", quantity: 1, total: "90.00" }]
        },
        {
          status: "refunded",
          total: "25.00",
          currency: "USD",
          dateCreated: "2026-12-25T13:00:00.000Z",
          lineItems: [{ productId: 14, name: "Refunded Mug", quantity: 1, total: "25.00" }]
        },
        {
          status: "failed",
          total: "15.00",
          dateCreated: "2026-12-25T14:00:00.000Z",
          lineItems: [{ productId: 15, name: "Failed Print", quantity: 1, total: "15.00" }]
        },
        {
          status: "trash",
          total: "12.00",
          dateCreated: "2026-12-25T15:00:00.000Z",
          lineItems: [{ productId: 16, name: "Trash Item", quantity: 1, total: "12.00" }]
        }
      ]
    },
    etsy: {
      receipts: [
        {
          grandtotal: { amount: 2500, divisor: 100, currency_code: "USD" },
          created_timestamp: Math.floor(Date.parse("2026-12-25T12:00:00.000Z") / 1000),
          was_paid: true,
          transactions: [{ title: "Linen Tote", quantity: 1, price: { amount: 2500, divisor: 100 } }]
        },
        {
          grandtotal: { amount: 8000, divisor: 100, currency_code: "USD" },
          created_timestamp: Math.floor(Date.parse("2026-12-25T16:00:00.000Z") / 1000),
          is_canceled: true,
          was_paid: true,
          transactions: [{ title: "Canceled Print", quantity: 1, price: { amount: 8000, divisor: 100 } }]
        },
        {
          grandtotal: { amount: 1800, divisor: 100, currency_code: "USD" },
          created_timestamp: Math.floor(Date.parse("2026-12-25T17:00:00.000Z") / 1000),
          was_paid: false,
          transactions: [{ title: "Unpaid Tote", quantity: 1, price: { amount: 1800, divisor: 100 } }]
        },
        {
          grandtotal: { amount: 2200, divisor: 100, currency_code: "USD" },
          created_timestamp: Math.floor(Date.parse("2026-12-25T18:00:00.000Z") / 1000),
          status: "refunded",
          was_paid: true,
          transactions: [{ title: "Refunded Tote", quantity: 1, price: { amount: 2200, divisor: 100 } }]
        }
      ]
    }
  }, { now });

  assert.equal(digest.stores.find(store => store.platform === "woocommerce").orders7d, 1);
  assert.equal(digest.stores.find(store => store.platform === "woocommerce").revenue7d, 40);
  assert.equal(digest.stores.find(store => store.platform === "etsy").orders7d, 1);
  assert.equal(digest.stores.find(store => store.platform === "etsy").revenue7d, 25);
  assert.equal(digest.topProducts.some(item => /Cancelled|Refunded|Failed|Trash|Canceled|Unpaid/.test(item.name)), false);
  assert.equal(digest.topProducts.some(item => item.name === "Starter Kit"), true);
  assert.equal(digest.topProducts.some(item => item.name === "Linen Tote"), true);
});

test("failed store reads preserve the previous commerce digest and do not refresh observedAt", () => {
  const previous = {
    windowDays: 7,
    stores: [{ platform: "woocommerce", currency: "USD", orders7d: 3, revenue7d: 120, prevOrders7d: 1, prevRevenue7d: 40 }],
    topProducts: [{ platform: "woocommerce", name: "Starter Kit", units: 3, revenue: 120 }],
    memberships: { activePatrons: 4, newPatrons7d: 1, cancelled7d: 0 },
    observedAt: "2026-12-27T06:00:00.000Z"
  };
  const failed = finalizeCommerceDigestCollection({
    previous,
    sources: { woocommerce: null, etsy: null, patreon: null, shopify: null },
    outcomes: { woocommerce: "failed", etsy: "skipped", patreon: "skipped", shopify: "skipped" },
    now: Date.parse("2026-12-27T12:00:00.000Z")
  });
  assert.equal(failed, previous);
  assert.equal(failed.observedAt, "2026-12-27T06:00:00.000Z");
  assert.equal(failed.stores[0].revenue7d, 120);
  assert.equal(commerceDigestIsFresh(failed, Date.parse("2026-12-27T12:30:00.000Z")), false);

  const partial = finalizeCommerceDigestCollection({
    previous: {
      ...previous,
      stores: [
        ...previous.stores,
        { platform: "etsy", currency: "USD", orders7d: 2, revenue7d: 50, prevOrders7d: 0, prevRevenue7d: 0 }
      ],
      topProducts: [
        ...previous.topProducts,
        { platform: "etsy", name: "Linen Tote", units: 2, revenue: 50 }
      ]
    },
    sources: {
      woocommerce: {
        orders: [{
          status: "completed",
          total: "10.00",
          currency: "USD",
          dateCreated: "2026-12-26T12:00:00.000Z",
          lineItems: [{ name: "Mini Kit", quantity: 1, total: "10.00" }]
        }]
      }
    },
    outcomes: { woocommerce: "ok", etsy: "failed", patreon: "skipped", shopify: "skipped" },
    now: Date.parse("2026-12-27T12:00:00.000Z")
  });
  assert.equal(partial.stores.find(store => store.platform === "woocommerce").revenue7d, 10);
  assert.equal(partial.stores.find(store => store.platform === "etsy").revenue7d, 50);
  assert.equal(partial.topProducts.some(item => item.name === "Linen Tote"), true);
  assert.notEqual(partial.observedAt, previous.observedAt);
});

test("connected stores that cannot be read keep prior commerce slices and observedAt", () => {
  const previous = {
    windowDays: 7,
    stores: [
      { platform: "woocommerce", currency: "USD", orders7d: 3, revenue7d: 120, prevOrders7d: 1, prevRevenue7d: 40 },
      { platform: "etsy", currency: "USD", orders7d: 2, revenue7d: 50, prevOrders7d: 0, prevRevenue7d: 0 },
      { platform: "patreon", currency: "", orders7d: 1, revenue7d: 0, prevOrders7d: 0, prevRevenue7d: 0, label: "membership" }
    ],
    topProducts: [
      { platform: "woocommerce", name: "Starter Kit", units: 3, revenue: 120 },
      { platform: "etsy", name: "Linen Tote", units: 2, revenue: 50 }
    ],
    memberships: { activePatrons: 4, newPatrons7d: 1, cancelled7d: 0 },
    observedAt: "2026-12-27T06:00:00.000Z"
  };

  const allSkipped = finalizeCommerceDigestCollection({
    previous,
    sources: { woocommerce: null, etsy: null, patreon: null, shopify: null },
    outcomes: { woocommerce: "skipped", etsy: "skipped", patreon: "skipped", shopify: "skipped" },
    connected: ["woocommerce", "etsy", "patreon"],
    now: Date.parse("2026-12-27T12:00:00.000Z")
  });
  assert.equal(allSkipped, previous);
  assert.equal(allSkipped.observedAt, "2026-12-27T06:00:00.000Z");
  assert.equal(allSkipped.stores.find(store => store.platform === "woocommerce").revenue7d, 120);
  assert.equal(commerceDigestIsFresh(allSkipped, Date.parse("2026-12-27T12:30:00.000Z")), false);

  const partialSkipped = finalizeCommerceDigestCollection({
    previous,
    sources: {
      woocommerce: {
        orders: [{
          status: "completed",
          total: "10.00",
          currency: "USD",
          dateCreated: "2026-12-26T12:00:00.000Z",
          lineItems: [{ name: "Mini Kit", quantity: 1, total: "10.00" }]
        }]
      }
    },
    outcomes: { woocommerce: "ok", etsy: "skipped", patreon: "failed", shopify: "skipped" },
    connected: ["woocommerce", "etsy", "patreon"],
    now: Date.parse("2026-12-27T12:00:00.000Z")
  });
  assert.equal(partialSkipped.stores.find(store => store.platform === "woocommerce").revenue7d, 10);
  assert.equal(partialSkipped.stores.find(store => store.platform === "etsy").revenue7d, 50);
  assert.equal(partialSkipped.stores.find(store => store.platform === "patreon").label, "membership");
  assert.equal(partialSkipped.topProducts.some(item => item.name === "Linen Tote"), true);
  assert.equal(partialSkipped.memberships.activePatrons, 4);
  assert.notEqual(partialSkipped.observedAt, previous.observedAt);

  const disconnected = finalizeCommerceDigestCollection({
    previous,
    sources: {
      woocommerce: {
        orders: [{
          status: "completed",
          total: "10.00",
          currency: "USD",
          dateCreated: "2026-12-26T12:00:00.000Z",
          lineItems: [{ name: "Mini Kit", quantity: 1, total: "10.00" }]
        }]
      }
    },
    outcomes: { woocommerce: "ok", etsy: "skipped", patreon: "skipped", shopify: "skipped" },
    connected: ["woocommerce"],
    now: Date.parse("2026-12-27T12:00:00.000Z")
  });
  assert.equal(disconnected.stores.some(store => store.platform === "etsy"), false);
  assert.equal(disconnected.topProducts.some(item => item.name === "Linen Tote"), false);
});

test("Meta Graph errors preserve HTTP status so 429 backoff can run", async () => {
  const source = await readFile(new URL("./server.mjs", import.meta.url), "utf8");
  const metaGraph = source.slice(source.indexOf("async function metaGraph("), source.indexOf("function instagramJsonObject("));
  assert.match(metaGraph, /error\.status = response\.status/);
  assert.match(metaGraph, /retryAfterSeconds/);
  const backoff = source.slice(source.indexOf("async function providerCallWithBackoff("), source.indexOf("function ownerAccountIds("));
  assert.match(backoff, /status !== 429/);
  const collector = source.slice(source.indexOf("async function collectCommerceDigestForWorkspace("), source.indexOf("async function collectAudienceSignalsForWorkspace("));
  assert.match(collector, /finalizeCommerceDigestCollection/);
  assert.match(collector, /connected\.push\("woocommerce"\)/);
  assert.match(collector, /connected\.push\("etsy"\)/);
  assert.match(collector, /connected\.push\("patreon"\)/);
  assert.match(collector, /if \(!hasCommerceAccount\) \{/);
  assert.match(collector, /model\.commerceDigest = null/);
  assert.match(collector, /hasRetainedCommerceAccount/);
  assert.match(collector, /providerCredentialHydrationFailed/);
  assert.doesNotMatch(collector, /if \(!hasCommerceAccount\) return model\.commerceDigest \|\| null;/);
  const rehydrate = source.slice(source.indexOf("async function supabaseGetWorkspaceModel("), source.indexOf("async function modelForSession("));
  assert.match(rehydrate, /markProviderCredentialHydrationFailed\(model\)/);
  assert.match(source, /provider_tokens hydration returned no payload/);
  assert.doesNotMatch(collector, /catch\(\(\) => \(\{ orders: \[\] \}\)\)/);
  assert.doesNotMatch(collector, /sources\.etsy = \{ receipts: \[\] \}/);
});

test("live metrics merge by label+source and TikTok privacy requires an allowed explicit choice", () => {
  const observedAt = "2026-12-27T00:00:00.000Z";
  const merged = mergeProviderLiveMetrics(
    [{ label: "Instagram reach", value: "10", kind: "live", source: "Instagram insights reach", observedAt: "2026-12-26T00:00:00.000Z" }],
    [{ label: "Instagram reach", value: "12", kind: "live", source: "Instagram insights reach", observedAt }]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].value, "12");
  assert.equal(merged[0].kind, "live");
  assert.equal(merged[0].observedAt, observedAt);
  assert.equal(tiktokPrivacyChoice("", { required: true }).status, 409);
  assert.equal(tiktokPrivacyChoice("FRIENDS", { required: true }).ok, false);
  assert.equal(tiktokPrivacyChoice("SELF_ONLY", { required: true }).privacyLevel, "SELF_ONLY");
  const skipped = mapMetaCommentToResponseEvent({
    platform: "instagram",
    commentId: "c-owner",
    text: "mine",
    fromId: IG_USER_ID,
    targetAccountId: IG_USER_ID
  });
  assert.equal(skipped, null);
  const local = mergeLocalResponseEvents([], [
    { provider: "instagram", providerEventId: "c1", body: "hello" },
    { provider: "instagram", providerEventId: "c1", body: "hello again" }
  ]);
  assert.equal(local.events.length, 1);
});

test("local mode persists webhook comments, skips owners and duplicates, and blocks model injection", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cross-platform-signals-"));
  const graph = await startGraphMock();
  let app = await startApp({ dataDir, graphBase: graph.base });
  try {
    const session = await signup(app.base, `barton.cory.m+signals-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await stopChild(app.child);
    const modelPath = path.join(dataDir, "model.json");
    const document = JSON.parse(await readFile(modelPath, "utf8"));
    await writeFile(modelPath, `${JSON.stringify(injectAccounts(document, session))}\n`);
    app = await startApp({ dataDir, graphBase: graph.base });

    const payload = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-webhook-1",
            text: "Can I get the guide?",
            from: { id: "commenter-1", username: "lee" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const raw = JSON.stringify(payload);
    const webhook = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(raw) },
      body: raw
    });
    const webhookBody = await webhook.json();
    assert.equal(webhook.status, 200, JSON.stringify(webhookBody) + app.output.text);
    const afterFirst = await readWorkspace(dataDir, session.workspace.id);
    assert.equal((afterFirst.responseEvents || []).some(event => event.providerEventId === "ig-webhook-1" || event.provider_event_id === "ig-webhook-1"), true);

    const replay = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(raw) },
      body: raw
    });
    assert.equal(replay.status, 200);
    const afterReplay = await readWorkspace(dataDir, session.workspace.id);
    assert.equal((afterReplay.responseEvents || []).filter(event => (event.providerEventId || event.provider_event_id) === "ig-webhook-1").length, 1);

    const ownerPayload = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-owner-comment",
            text: "Owner note",
            from: { id: IG_USER_ID, username: "signalig" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const ownerRaw = JSON.stringify(ownerPayload);
    const ownerWebhook = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(ownerRaw) },
      body: ownerRaw
    });
    assert.equal(ownerWebhook.status, 200);
    const afterOwner = await readWorkspace(dataDir, session.workspace.id);
    assert.equal((afterOwner.responseEvents || []).some(event => (event.providerEventId || event.provider_event_id) === "ig-owner-comment"), false);

    const igComments = await fetch(`${app.base}/api/meta/instagram/comments`, { headers });
    const igBody = await igComments.json();
    assert.equal(igComments.status, 200, JSON.stringify(igBody) + app.output.text);
    const bluesky = await fetch(`${app.base}/api/bluesky/notifications`, { headers });
    const blueskyBody = await bluesky.json();
    assert.equal(bluesky.status, 200, JSON.stringify(blueskyBody) + app.output.text);
    const mastodon = await fetch(`${app.base}/api/mastodon/notifications`, { headers });
    const mastodonBody = await mastodon.json();
    assert.equal(mastodon.status, 200, JSON.stringify(mastodonBody) + app.output.text);
    assert.equal(JSON.stringify(mastodonBody).includes("<p>"), false);

    const replyDry = await fetch(`${app.base}/api/bluesky/reply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Thanks", parent: { uri: "at://did:plc:fan1/app.bsky.feed.post/reply1", cid: "cid-reply" } })
    });
    const replyDryBody = await replyDry.json();
    assert.equal(replyDry.status, 200, JSON.stringify(replyDryBody));
    assert.equal(replyDryBody.dryRun, true);

    const insights = await fetch(`${app.base}/api/meta/insights/instagram`, { headers });
    assert.equal(insights.status, 200, await insights.text() + app.output.text);

    const score = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const scoreBody = await score.json();
    assert.equal(score.status, 200, JSON.stringify(scoreBody) + app.output.text);
    assert.equal(typeof scoreBody.commerceDigest === "object" || scoreBody.commerceDigest === null, true);
    const breakdown = scoreBody.digest?.providerBreakdown || {};
    assert.equal(Boolean(breakdown.instagram || breakdown.bluesky || breakdown.mastodon), true, JSON.stringify(scoreBody));

    const stored = await readWorkspace(dataDir, session.workspace.id);
    assert.equal((stored.providerLiveMetrics || []).every(metric => metric.kind === "live" && metric.observedAt), true);
    assert.equal((stored.responseEvents || []).length > 0, true);

    const loaded = await fetch(`${app.base}/api/model`, { headers });
    const loadedBody = await loaded.json();
    const forged = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        expectedRevision: loadedBody.persistence?.revision,
        kind: "model-save",
        request: {
          ...loadedBody,
          providerLiveMetrics: [{ label: "Forged", value: "999", kind: "live", source: "browser", observedAt: new Date().toISOString() }],
          commerceDigest: { windowDays: 7, stores: [{ platform: "forged" }], topProducts: [], memberships: {}, observedAt: new Date().toISOString() },
          responseEvents: [{ provider: "instagram", providerEventId: "forged", body: "nope" }]
        }
      })
    });
    assert.equal(forged.status, 200, await forged.text() + app.output.text);
    const afterForge = await readWorkspace(dataDir, session.workspace.id);
    assert.equal((afterForge.providerLiveMetrics || []).some(metric => metric.label === "Forged"), false);
    assert.notEqual(afterForge.commerceDigest?.stores?.[0]?.platform, "forged");
    assert.equal((afterForge.responseEvents || []).some(event => event.providerEventId === "forged"), false);

    const missingPrivacy = await fetch(`${app.base}/api/tiktok/publish`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        live: true,
        mode: "direct",
        caption: "Needs privacy",
        videoUrl: "https://media.example.test/synthetic.mp4"
      })
    });
    const missingBody = await missingPrivacy.json();
    assert.equal(missingPrivacy.status, 409, JSON.stringify(missingBody));
    assert.match(missingBody.error, /Choose a TikTok privacy level/);

    const invalidPrivacy = await fetch(`${app.base}/api/tiktok/publish`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        live: false,
        mode: "direct",
        caption: "Bad privacy",
        videoUrl: "https://media.example.test/synthetic.mp4",
        privacyLevel: "FRIENDS"
      })
    });
    assert.equal(invalidPrivacy.status, 409);

    const allowedPrivacy = await fetch(`${app.base}/api/tiktok/publish`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        live: false,
        mode: "direct",
        caption: "Allowed privacy",
        videoUrl: "https://media.example.test/synthetic.mp4",
        privacyLevel: "PUBLIC_TO_EVERYONE"
      })
    });
    const allowedBody = await allowedPrivacy.json();
    assert.equal(allowedPrivacy.status, 200, JSON.stringify(allowedBody));
    assert.equal(allowedBody.wouldSubmit.privacyLevel, "PUBLIC_TO_EVERYONE");
  } finally {
    await stopChild(app.child);
    await graph.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("disconnecting every commerce store clears a stale digest while a connected-store outage preserves it", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cross-platform-commerce-digest-"));
  const graph = await startGraphMock();
  let app = await startApp({ dataDir, graphBase: graph.base });
  try {
    const session = await signup(app.base, `barton.cory.m+commerce-digest-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await stopChild(app.child);

    const freshObservedAt = new Date().toISOString();
    await writeWorkspaceContent(dataDir, session.workspace.id, content => {
      content.connectedAccounts = (content.connectedAccounts || []).filter(account => !["woocommerce", "etsy", "patreon", "shopify"].includes(account.platform));
      content.commerceDigest = staleCommerceDigest(freshObservedAt);
    });
    app = await startApp({ dataDir, graphBase: graph.base });
    const clearedScore = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const clearedBody = await clearedScore.json();
    assert.equal(clearedScore.status, 200, JSON.stringify(clearedBody) + app.output.text);
    assert.equal(clearedBody.commerceDigest, null, JSON.stringify(clearedBody.commerceDigest));
    const afterClear = await readWorkspace(dataDir, session.workspace.id);
    assert.equal(afterClear.commerceDigest == null, true, JSON.stringify(afterClear.commerceDigest));
    await stopChild(app.child);

    const staleObservedAt = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    await writeWorkspaceContent(dataDir, session.workspace.id, content => {
      content.connectedAccounts = [{
        ...connectedWooCommerceAccount(session),
        providerAccountId: "https://woo-outage.example.test",
        storeUrl: "https://woo-outage.example.test"
      }];
      content.commerceDigest = staleCommerceDigest(staleObservedAt);
    });
    app = await startApp({ dataDir, graphBase: graph.base });
    const preservedScore = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const preservedBody = await preservedScore.json();
    assert.equal(preservedScore.status, 200, JSON.stringify(preservedBody) + app.output.text);
    assert.equal(preservedBody.commerceDigest?.stores?.[0]?.revenue7d, 120);
    assert.equal(preservedBody.commerceDigest?.topProducts?.[0]?.name, "Starter Kit");
    assert.equal(preservedBody.commerceDigest?.observedAt, staleObservedAt);
    const afterOutage = await readWorkspace(dataDir, session.workspace.id);
    assert.equal(afterOutage.commerceDigest?.stores?.[0]?.revenue7d, 120);
    assert.equal(afterOutage.commerceDigest?.observedAt, staleObservedAt);
  } finally {
    await stopChild(app.child);
    await graph.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("needsReconnect commerce accounts preserve the prior digest instead of clearing it", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cross-platform-commerce-reconnect-"));
  const graph = await startGraphMock();
  let app = await startApp({ dataDir, graphBase: graph.base });
  try {
    const session = await signup(app.base, `barton.cory.m+commerce-reconnect-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await stopChild(app.child);
    const staleObservedAt = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    await writeWorkspaceContent(dataDir, session.workspace.id, content => {
      content.connectedAccounts = [
        {
          id: "acct-etsy-signals",
          platform: "etsy",
          oauthProvider: "etsy",
          providerAccountId: "123456789",
          name: "Signal Etsy",
          status: "not connected",
          needsReconnect: true,
          lastTokenError: "Etsy token refresh failed: 503",
          connectedAt: null,
          credential: encryptCredential("etsy-access-token"),
          refreshCredential: encryptCredential("etsy-refresh-token"),
          ownerUserId: session.user.id,
          workspaceId: session.workspace.id
        },
        {
          id: "acct-patreon-signals",
          platform: "patreon",
          oauthProvider: "patreon",
          providerAccountId: "patreon-campaign-1",
          name: "Signal Patreon",
          status: "not connected",
          needsReconnect: true,
          refreshError: "Patreon token refresh failed: 429",
          connectedAt: null,
          credential: encryptCredential("patreon-access-token"),
          refreshCredential: encryptCredential("patreon-refresh-token"),
          ownerUserId: session.user.id,
          workspaceId: session.workspace.id
        }
      ];
      content.commerceDigest = staleCommerceDigest(staleObservedAt);
    });
    app = await startApp({ dataDir, graphBase: graph.base });
    const score = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const body = await score.json();
    assert.equal(score.status, 200, JSON.stringify(body) + app.output.text);
    assert.equal(body.commerceDigest?.stores?.[0]?.revenue7d, 120);
    assert.equal(body.commerceDigest?.topProducts?.[0]?.name, "Starter Kit");
    assert.equal(body.commerceDigest?.observedAt, staleObservedAt);
    const stored = await readWorkspace(dataDir, session.workspace.id);
    assert.equal(stored.commerceDigest?.stores?.[0]?.revenue7d, 120);
    assert.equal(stored.commerceDigest?.observedAt, staleObservedAt);
  } finally {
    await stopChild(app.child);
    await graph.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("clearing a disconnected digest does not cache emptiness, so reconnecting a store refreshes immediately", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cross-platform-commerce-reconnect-refresh-"));
  const graph = await startGraphMock();
  let app = await startApp({ dataDir, graphBase: graph.base });
  try {
    const session = await signup(app.base, `barton.cory.m+commerce-refresh-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await stopChild(app.child);
    await writeWorkspaceContent(dataDir, session.workspace.id, content => {
      content.connectedAccounts = (content.connectedAccounts || []).filter(account => !["woocommerce", "etsy", "patreon", "shopify"].includes(account.platform));
      content.commerceDigest = staleCommerceDigest(new Date().toISOString());
    });
    app = await startApp({ dataDir, graphBase: graph.base });
    const cleared = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const clearedBody = await cleared.json();
    assert.equal(cleared.status, 200, JSON.stringify(clearedBody) + app.output.text);
    assert.equal(clearedBody.commerceDigest, null);
    await stopChild(app.child);

    await writeWorkspaceContent(dataDir, session.workspace.id, content => {
      content.connectedAccounts = [connectedWooCommerceAccount(session)];
      content.commerceDigest = null;
    });
    app = await startApp({ dataDir, graphBase: graph.base });
    const refreshed = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const refreshedBody = await refreshed.json();
    assert.equal(refreshed.status, 200, JSON.stringify(refreshedBody) + app.output.text);
    assert.equal(refreshedBody.commerceDigest?.stores?.[0]?.platform, "woocommerce");
    assert.equal(refreshedBody.commerceDigest?.stores?.[0]?.revenue7d, 55);
    assert.equal(refreshedBody.commerceDigest?.topProducts?.[0]?.name, "Reconnect Kit");
    assert.equal(Boolean(refreshedBody.commerceDigest?.observedAt), true);
  } finally {
    await stopChild(app.child);
    await graph.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("degraded provider credential hydration preserves the prior commerce digest", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cross-platform-commerce-hydration-"));
  const graph = await startGraphMock();
  let app = await startApp({ dataDir, graphBase: graph.base });
  try {
    const session = await signup(app.base, `barton.cory.m+commerce-hydration-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    await stopChild(app.child);
    const staleObservedAt = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    await writeWorkspaceContent(dataDir, session.workspace.id, content => {
      content.connectedAccounts = [];
      content.commerceDigest = staleCommerceDigest(staleObservedAt);
      content.providerCredentialHydrationFailed = true;
    });
    app = await startApp({ dataDir, graphBase: graph.base });
    const score = await fetch(`${app.base}/api/intelligence/signal-score`, { headers });
    const body = await score.json();
    assert.equal(score.status, 200, JSON.stringify(body) + app.output.text);
    assert.equal(body.commerceDigest?.stores?.[0]?.revenue7d, 120);
    assert.equal(body.commerceDigest?.observedAt, staleObservedAt);
  } finally {
    await stopChild(app.child);
    await graph.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
