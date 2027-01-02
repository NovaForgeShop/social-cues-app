// Pre-launch legal, privacy, and platform-policy contract checks.
// Run from the repository root: node --test pre-launch-compliance.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  applyRetentionToModel,
  excludePlatformsFromCueEngineInput,
  platformMatches,
  purgeModelPlatformData,
  youtubeAiConsentGranted
} from "./compliance-purge.mjs";
import { tiktokDirectPostChoices } from "./audience-signal-helpers.mjs";
import {
  etsyTrademarkDisclaimer,
  googleApiLimitedUseDisclosure,
  legalEntityName,
  legalMailingAddress
} from "./legal-pages.mjs";

const ENCRYPTION_KEY = "pre-launch-compliance-encryption-key";
const SESSION_SECRET = "pre-launch-compliance-session-secret";
const META_SECRET = "pre-launch-meta-app-secret";
const INSTAGRAM_SECRET = "pre-launch-instagram-app-secret";
const SHOPIFY_SECRET = `shpss_${"d".repeat(32)}`;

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

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 4000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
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

function encryptCredential(value) {
  const key = crypto.createHash("sha256").update(ENCRYPTION_KEY).digest();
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

function signedMetaRequest(payload, secret = META_SECRET) {
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  return `${signature}.${encodedPayload}`;
}

async function readDocument(dataDir) {
  return JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
}

async function patchWorkspace(dataDir, workspaceId, patch) {
  const document = await readDocument(dataDir);
  document.workspaces[workspaceId].content = {
    ...document.workspaces[workspaceId].content,
    ...patch
  };
  await writeFile(path.join(dataDir, "model.json"), `${JSON.stringify(document)}\n`);
  return document;
}

async function startApp(dataDir) {
  const port = await availablePort();
  const guardPath = path.join(dataDir, `guard-${port}.mjs`);
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (target.hostname === "oauth2.googleapis.com" && target.pathname === "/revoke") {
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (target.hostname === "open.tiktokapis.com") {
    return new Response(JSON.stringify({ data: { publish_id: "tiktok-compliance-publish", creator_nickname: "Compliance Creator", privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"], comment_disabled: false, duet_disabled: true, stitch_disabled: false, max_video_post_duration_sec: 60 } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    throw new Error("External HTTP request blocked: " + target.href);
  }
  return originalFetch(input, init);
};
`);
  const output = { text: "" };
  const child = spawn(process.execPath, [
    `--import=${pathToFileURL(guardPath).href}`,
    "server.mjs"
  ], {
    cwd: path.dirname(new URL(import.meta.url).pathname),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      META_APP_ID: "meta-compliance-app",
      META_APP_SECRET: META_SECRET,
      INSTAGRAM_APP_ID: "ig-compliance-app",
      INSTAGRAM_APP_SECRET: INSTAGRAM_SECRET,
      SHOPIFY_CLIENT_ID: "e".repeat(32),
      SHOPIFY_CLIENT_SECRET: SHOPIFY_SECRET,
      TIKTOK_CLIENT_KEY: "tiktok-compliance-key",
      TIKTOK_CLIENT_SECRET: "tiktok-compliance-secret"
    }),
    stdio: ["ignore", "pipe", "pipe"]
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
      name: "Compliance Owner",
      email,
      password: "compliance-password-2026",
      workspaceName: "Compliance Workspace"
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

test("legal pages disclose the LLC, subprocessors, YouTube Limited Use, and platform terms", async () => {
  const privacy = await readFile(new URL("./legal-pages.mjs", import.meta.url), "utf8");
  const terms = privacy;
  assert.match(privacy, /Social Cues App LLC/);
  assert.match(privacy, /30 Indian Creek TRL, Sharpsburg, GA 30277/);
  for (const vendor of ["Supabase", "Vercel", "Stripe", "Sentry", "OpenAI", "ElevenLabs", "OpusClip", "HeyGen", "Canva"]) {
    assert.match(privacy, new RegExp(vendor));
  }
  assert.match(privacy, /YouTube API Services/);
  assert.match(privacy, /https:\/\/policies\.google\.com\/privacy/);
  assert.match(privacy, /https:\/\/security\.google\.com\/settings\/security\/permissions/);
  assert.match(privacy, /Google API Services User Data Policy, including the Limited Use requirements/);
  assert.match(privacy, /lawful bases|Contract/);
  assert.match(privacy, /CCPA\/CPRA/);
  assert.match(privacy, /30 days/);
  assert.match(privacy, /7 days/);
  assert.match(privacy, /not used to train OpenAI models/);
  assert.match(privacy, /at least 13/);
  assert.equal(googleApiLimitedUseDisclosure.includes("Limited Use requirements"), true);
  assert.equal(legalEntityName, "Social Cues App LLC");
  assert.equal(legalMailingAddress.includes("Sharpsburg"), true);
  assert.match(terms, /YouTube Terms of Service/);
  assert.equal(etsyTrademarkDisclaimer, "The term 'Etsy' is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified by Etsy, Inc.");
});

test("TikTok Direct Post helpers enforce commercial, interaction, duration, and declaration rules", () => {
  const missingMusic = tiktokDirectPostChoices({ live: true }, { privacyLevel: "PUBLIC_TO_EVERYONE", mode: "direct" });
  assert.equal(missingMusic.ok, false);
  const brandedSelf = tiktokDirectPostChoices({
    live: true,
    musicUsageConfirmed: true,
    brandContentToggle: true
  }, { privacyLevel: "SELF_ONLY", mode: "direct" });
  assert.equal(brandedSelf.ok, false);
  const defaults = tiktokDirectPostChoices({
    live: false,
    brandOrganicToggle: true
  }, { privacyLevel: "PUBLIC_TO_EVERYONE", mode: "direct" });
  assert.equal(defaults.ok, true);
  assert.equal(defaults.disableComment, true);
  assert.equal(defaults.disableDuet, true);
  assert.equal(defaults.disableStitch, true);
  assert.equal(defaults.brandOrganicToggle, true);
  const allowed = tiktokDirectPostChoices({
    live: true,
    musicUsageConfirmed: true,
    allowComment: true,
    allowDuet: false,
    videoDurationSec: 45,
    maxVideoPostDurationSec: 60
  }, { privacyLevel: "PUBLIC_TO_EVERYONE", mode: "direct" });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.disableComment, false);
  const tooLong = tiktokDirectPostChoices({
    live: false,
    videoDurationSec: 90,
    maxVideoPostDurationSec: 60
  }, { privacyLevel: "PUBLIC_TO_EVERYONE", mode: "direct" });
  assert.equal(tooLong.ok, false);
});

test("purge and retention helpers drop platform rows and expired cache", () => {
  const model = {
    settings: {},
    responseEvents: [
      { provider: "instagram", observedAt: new Date().toISOString() },
      { provider: "youtube", observedAt: new Date().toISOString() },
      { provider: "x", observedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() }
    ],
    providerLiveMetrics: [{ source: "YouTube Analytics" }, { source: "Instagram Insights" }],
    metaWebhookEvents: [{ receivedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() }]
  };
  assert.equal(youtubeAiConsentGranted(model), false);
  const filtered = excludePlatformsFromCueEngineInput({
    events: model.responseEvents,
    liveMetrics: model.providerLiveMetrics,
    platforms: ["youtube", "x"]
  });
  assert.equal(filtered.events.every(item => item.provider === "instagram"), true);
  purgeModelPlatformData(model, ["youtube"]);
  assert.equal(model.responseEvents.some(item => item.provider === "youtube"), false);
  assert.equal(platformMatches("Social Cues Meta capability matrix", ["x"]), false);
  assert.equal(platformMatches("X API", ["x"]), true);
  const xSafe = {
    responseEvents: [
      { provider: "x", source: "X API", observedAt: new Date().toISOString() },
      { provider: "meta", source: "Social Cues Meta capability matrix", observedAt: new Date().toISOString() }
    ]
  };
  purgeModelPlatformData(xSafe, ["x"]);
  assert.equal(xSafe.responseEvents.length, 1);
  assert.equal(xSafe.responseEvents[0].source, "Social Cues Meta capability matrix");
  const retained = applyRetentionToModel({
    responseEvents: [
      { provider: "instagram", observedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() },
      { provider: "x", observedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() },
      { provider: "instagram", observedAt: new Date().toISOString() }
    ],
    metaWebhookEvents: [{ receivedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() }]
  });
  assert.equal(retained.responseEvents > 0, true);
});

test("public legal routes, interactive deletion status, Meta purge, YouTube/X/Shopify disconnect, TikTok validation, account deletion, and retention", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-compliance-"));
  const app = await startApp(dataDir);
  try {
    const privacy = await fetch(`${app.base}/privacy`);
    const privacyHtml = await privacy.text();
    assert.equal(privacy.status, 200);
    assert.match(privacyHtml, /Social Cues App LLC/);
    assert.match(privacyHtml, /30 Indian Creek TRL, Sharpsburg, GA 30277/);
    assert.match(privacyHtml, /https:\/\/policies\.google\.com\/privacy/);
    assert.match(privacyHtml, /https:\/\/security\.google\.com\/settings\/security\/permissions/);
    assert.match(privacyHtml, /Limited Use requirements/);
    assert.match(privacyHtml, /Supabase/);
    assert.match(privacyHtml, /Sentry/);
    assert.match(privacyHtml, /HeyGen/);
    assert.match(privacyHtml, /Canva/);

    const terms = await fetch(`${app.base}/terms`);
    const termsHtml = await terms.text();
    assert.equal(terms.status, 200);
    assert.match(termsHtml, /Social Cues App LLC/);
    assert.match(termsHtml, /State of Georgia/);
    assert.match(termsHtml, /https:\/\/www\.youtube\.com\/t\/terms/);
    assert.match(termsHtml, /The term 'Etsy' is a trademark of Etsy, Inc/);
    assert.match(termsHtml, /Alpha 20% off forever/);
    assert.match(termsHtml, /AS IS/);

    const session = await signup(app.base, `barton.cory.m+compliance-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    const metaUserId = "998877665544";
    await patchWorkspace(dataDir, session.workspace.id, {
      connectedAccounts: [
        {
          id: "acct-ig",
          platform: "instagram",
          oauthProvider: "instagram",
          status: "connected",
          providerAccountId: metaUserId,
          instagramUserId: metaUserId,
          credential: encryptCredential("ig-token"),
          workspaceId: session.workspace.id,
          ownerUserId: session.user.id
        },
        {
          id: "acct-yt",
          platform: "youtube",
          oauthProvider: "youtube",
          status: "connected",
          providerAccountId: "yt-channel-1",
          credential: encryptCredential("yt-access"),
          refreshCredential: encryptCredential("yt-refresh"),
          workspaceId: session.workspace.id,
          ownerUserId: session.user.id
        },
        {
          id: "acct-x",
          platform: "x",
          oauthProvider: "x",
          status: "connected",
          providerAccountId: "x-user-1",
          credential: encryptCredential("x-token"),
          workspaceId: session.workspace.id,
          ownerUserId: session.user.id
        },
        {
          id: "acct-shop",
          platform: "shopify",
          oauthProvider: "shopify",
          status: "connected",
          providerAccountId: "compliance-shop.myshopify.com",
          handle: "compliance-shop.myshopify.com",
          credential: encryptCredential("shop-token"),
          workspaceId: session.workspace.id,
          ownerUserId: session.user.id
        }
      ],
      responseEvents: [
        { id: "evt-ig", provider: "instagram", platform: "instagram", providerEventId: "ig-1", body: "Need pricing?", observedAt: new Date().toISOString(), workspaceId: session.workspace.id, ownerUserId: session.user.id },
        { id: "evt-yt", provider: "youtube", platform: "youtube", providerEventId: "yt-1", body: "Great video", observedAt: new Date().toISOString(), workspaceId: session.workspace.id, ownerUserId: session.user.id },
        { id: "evt-x", provider: "x", platform: "x", providerEventId: "x-1", body: "Mentioned you", observedAt: new Date().toISOString(), workspaceId: session.workspace.id, ownerUserId: session.user.id },
        { id: "evt-old", provider: "instagram", platform: "instagram", providerEventId: "ig-old", body: "Old comment", observedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(), workspaceId: session.workspace.id, ownerUserId: session.user.id }
      ],
      providerLiveMetrics: [
        { label: "YouTube views", source: "YouTube Analytics", kind: "live", observedAt: new Date().toISOString() },
        { label: "X mentions", source: "X API", kind: "live", observedAt: new Date().toISOString() }
      ]
    });
    const document = await readDocument(dataDir);
    document.shared = document.shared || {};
    document.shared.metaWebhookEvents = [{ id: "wh-1", receivedAt: new Date().toISOString(), payload: { object: "instagram" } }];
    await writeFile(path.join(dataDir, "model.json"), `${JSON.stringify(document)}\n`);

    const deletion = await fetch(`${app.base}/api/meta/data-deletion`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        signed_request: signedMetaRequest({
          algorithm: "HMAC-SHA256",
          user_id: metaUserId,
          issued_at: Math.floor(Date.now() / 1000)
        }, INSTAGRAM_SECRET)
      })
    });
    const deletionBody = await deletion.json();
    assert.equal(deletion.status, 200, JSON.stringify(deletionBody) + app.output.text);
    assert.ok(deletionBody.confirmation_code);
    assert.match(deletionBody.url, /\/data-deletion-status\?code=/);

    const statusPage = await fetch(`${app.base}/data-deletion-status?code=${encodeURIComponent(deletionBody.confirmation_code)}`);
    const statusHtml = await statusPage.text();
    assert.equal(statusPage.status, 200);
    assert.match(statusHtml, /completed/);
    assert.match(statusHtml, new RegExp(deletionBody.confirmation_code));
    assert.doesNotMatch(statusHtml, /\/api\/meta\/data-deletion\/status\?code=YOUR_CODE/);

    const afterMeta = await readDocument(dataDir);
    const workspace = afterMeta.workspaces[session.workspace.id].content;
    assert.equal((workspace.responseEvents || []).some(item => item.provider === "instagram"), false);
    assert.equal((afterMeta.shared?.metaDeletionRequests || []).some(item => item.userId === metaUserId), false);
    assert.equal((afterMeta.shared?.metaDeletionRequests || []).some(item => item.confirmationCode === deletionBody.confirmation_code && item.userIdHash), true);

    const missingConfirm = await fetch(`${app.base}/api/account/delete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: "please" })
    });
    assert.equal(missingConfirm.status, 400);

    const consentOff = await fetch(`${app.base}/api/workspace/ai-consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ youtubeAiConsent: false })
    });
    assert.equal(consentOff.status, 200);
    const consentOn = await fetch(`${app.base}/api/workspace/ai-consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ youtubeAiConsent: true })
    });
    const consentBody = await consentOn.json();
    assert.equal(consentOn.status, 200, JSON.stringify(consentBody));
    assert.equal(consentBody.youtubeAiConsent, true);

    const youtubeDisconnect = await fetch(`${app.base}/api/accounts/youtube`, {
      method: "POST",
      headers,
      body: JSON.stringify({ disconnect: true, status: "not connected" })
    });
    assert.equal(youtubeDisconnect.status, 200, await youtubeDisconnect.text() + app.output.text);
    const afterYoutube = await readDocument(dataDir);
    const youtubeWorkspace = afterYoutube.workspaces[session.workspace.id].content;
    assert.equal((youtubeWorkspace.responseEvents || []).some(item => item.provider === "youtube"), false);
    assert.equal((youtubeWorkspace.connectedAccounts || []).some(item => item.platform === "youtube" && item.credential), false);

    const xDisconnect = await fetch(`${app.base}/api/accounts/x`, {
      method: "POST",
      headers,
      body: JSON.stringify({ disconnect: true, status: "not connected" })
    });
    assert.equal(xDisconnect.status, 200, await xDisconnect.text());
    const afterX = await readDocument(dataDir);
    assert.equal((afterX.workspaces[session.workspace.id].content.responseEvents || []).some(item => item.provider === "x"), false);

    const tiktokMissingMusic = await fetch(`${app.base}/api/tiktok/publish`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        live: true,
        mode: "direct",
        caption: "Needs declaration",
        videoUrl: "https://media.example.test/compliance.mp4",
        privacyLevel: "PUBLIC_TO_EVERYONE"
      })
    });
    assert.equal(tiktokMissingMusic.status, 409);

    const tiktokBrandedSelf = await fetch(`${app.base}/api/tiktok/publish`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        live: false,
        mode: "direct",
        caption: "Branded self only",
        videoUrl: "https://media.example.test/compliance.mp4",
        privacyLevel: "SELF_ONLY",
        brandContentToggle: true
      })
    });
    assert.equal(tiktokBrandedSelf.status, 409);

    const tiktokDryRun = await fetch(`${app.base}/api/tiktok/publish`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        live: false,
        mode: "direct",
        caption: "Dry run",
        videoUrl: "https://media.example.test/compliance.mp4",
        privacyLevel: "PUBLIC_TO_EVERYONE",
        brandOrganicToggle: true
      })
    });
    const tiktokDryBody = await tiktokDryRun.json();
    assert.equal([200, 409].includes(tiktokDryRun.status), true, JSON.stringify(tiktokDryBody));
    if (tiktokDryRun.status === 200) {
      assert.equal(tiktokDryBody.wouldSubmit.commentDisabled, true);
      assert.equal(tiktokDryBody.wouldSubmit.brandOrganicToggle, true);
    }

    const shopifyBody = JSON.stringify({ shop_domain: "compliance-shop.myshopify.com" });
    const badShopify = await fetch(`${app.base}/api/shopify/webhooks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Topic": "shop/redact",
        "X-Shopify-Hmac-Sha256": "invalid",
        "X-Shopify-Shop-Domain": "compliance-shop.myshopify.com"
      },
      body: shopifyBody
    });
    assert.equal(badShopify.status, 401);
    const shopifyHmac = crypto.createHmac("sha256", SHOPIFY_SECRET).update(shopifyBody).digest("base64");
    for (const topic of ["customers/data_request", "customers/redact", "shop/redact"]) {
      const payload = topic === "shop/redact" ? shopifyBody : JSON.stringify({ shop_domain: "compliance-shop.myshopify.com", customer: { id: 1 } });
      const hmac = crypto.createHmac("sha256", SHOPIFY_SECRET).update(payload).digest("base64");
      const response = await fetch(`${app.base}/api/shopify/webhooks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Topic": topic,
          "X-Shopify-Hmac-Sha256": hmac,
          "X-Shopify-Shop-Domain": "compliance-shop.myshopify.com"
        },
        body: payload
      });
      assert.equal(response.status, 200, `${topic} ${await response.text()}`);
    }
    void shopifyHmac;
    const afterShop = await readDocument(dataDir);
    assert.equal((afterShop.workspaces[session.workspace.id].content.connectedAccounts || []).some(item => item.platform === "shopify" && item.credential), false);

    const cron = await fetch(`${app.base}/api/cron/workers`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal([200, 503].includes(cron.status), true, await cron.text() + app.output.text);
    const afterCron = await readDocument(dataDir);
    assert.equal((afterCron.workspaces[session.workspace.id].content.responseEvents || []).some(item => item.providerEventId === "ig-old"), false);

    const deleted = await fetch(`${app.base}/api/account/delete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: "DELETE" })
    });
    const deletedBody = await deleted.json();
    assert.equal(deleted.status, 200, JSON.stringify(deletedBody) + app.output.text);
    assert.equal(deletedBody.deleted, true);
    const afterDeleteModel = await fetch(`${app.base}/api/model`, { headers });
    assert.equal(afterDeleteModel.status, 401);

    const appHtml = await readFile(new URL("./social-cues-app.html", import.meta.url), "utf8");
    assert.match(appHtml, /Allow Comment/);
    assert.match(appHtml, /Allow Duet/);
    assert.match(appHtml, /Allow Stitch/);
    assert.match(appHtml, /Your Brand/);
    assert.match(appHtml, /Branded Content/);
    assert.match(appHtml, /Music Usage Confirmation/);
    assert.match(appHtml, /Delete my account/);
    assert.match(appHtml, /youtubeAiConsentToggle/);
    const serverSource = await readFile(new URL("./server.mjs", import.meta.url), "utf8");
    assert.match(serverSource, /oauth2\.googleapis\.com\/revoke/);
    assert.doesNotMatch(serverSource, /shopifyScopes = \[[^\]]*read_orders/);
    assert.match(serverSource, /read_products/);
    assert.match(serverSource, /GOOGLE_BUSINESS_API_APPROVED/);
    assert.match(appHtml, /syncTikTokVariantCommercialLockout/);
    assert.match(appHtml, /videoDurationSec/);
  } finally {
    await stopChild(app.child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("unknown Meta user id does not wipe existing Meta workspace data", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-meta-unknown-"));
  const app = await startApp(dataDir);
  try {
    const session = await signup(app.base, `barton.cory.m+meta-unknown-${Date.now()}@gmail.com`);
    await patchWorkspace(dataDir, session.workspace.id, {
      connectedAccounts: [{
        id: "acct-ig-keep",
        platform: "instagram",
        oauthProvider: "instagram",
        status: "connected",
        providerAccountId: "111222333",
        instagramUserId: "111222333",
        credential: encryptCredential("ig-keep-token"),
        workspaceId: session.workspace.id,
        ownerUserId: session.user.id
      }],
      responseEvents: [{
        id: "evt-ig-keep",
        provider: "instagram",
        platform: "instagram",
        providerEventId: "keep-1",
        body: "Keep this comment",
        observedAt: new Date().toISOString(),
        workspaceId: session.workspace.id,
        ownerUserId: session.user.id
      }]
    });
    const deletion = await fetch(`${app.base}/api/meta/data-deletion`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        signed_request: signedMetaRequest({
          algorithm: "HMAC-SHA256",
          user_id: "999999999",
          issued_at: Math.floor(Date.now() / 1000)
        }, INSTAGRAM_SECRET)
      })
    });
    const deletionBody = await deletion.json();
    assert.equal(deletion.status, 200, JSON.stringify(deletionBody) + app.output.text);
    const after = await readDocument(dataDir);
    const workspace = after.workspaces[session.workspace.id].content;
    assert.equal((workspace.responseEvents || []).some(item => item.providerEventId === "keep-1"), true);
    assert.equal((workspace.connectedAccounts || []).some(item => item.providerAccountId === "111222333" && item.status === "connected"), true);
  } finally {
    await stopChild(app.child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("non-owner account deletion does not destroy the owner workspace", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-member-delete-"));
  const app = await startApp(dataDir);
  try {
    const owner = await signup(app.base, `barton.cory.m+owner-delete-${Date.now()}@gmail.com`);
    const member = await signup(app.base, `barton.cory.m+member-delete-${Date.now()}@gmail.com`);
    await patchWorkspace(dataDir, owner.workspace.id, {
      campaigns: [{
        id: "camp-owner-keep",
        title: "Owner campaign",
        brief: "Keep this campaign",
        workspaceId: owner.workspace.id,
        ownerUserId: owner.user.id
      }],
      connectedAccounts: [{
        id: "acct-owner-keep",
        platform: "instagram",
        oauthProvider: "instagram",
        status: "connected",
        providerAccountId: "owner-ig",
        workspaceId: owner.workspace.id,
        ownerUserId: owner.user.id
      }]
    });
    const document = await readDocument(dataDir);
    const memberUser = (document.shared?.authUsers || []).find(user => user.id === member.user.id);
    assert.ok(memberUser);
    memberUser.workspaceId = owner.workspace.id;
    await writeFile(path.join(dataDir, "model.json"), `${JSON.stringify(document)}\n`);

    const deleted = await fetch(`${app.base}/api/account/delete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${member.session.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" })
    });
    const deletedBody = await deleted.json();
    assert.equal(deleted.status, 200, JSON.stringify(deletedBody) + app.output.text);
    assert.equal(deletedBody.ownerDeletion, false);

    const ownerModel = await fetch(`${app.base}/api/model`, {
      headers: { Authorization: `Bearer ${owner.session.token}` }
    });
    const ownerBody = await ownerModel.json();
    assert.equal(ownerModel.status, 200, JSON.stringify(ownerBody) + app.output.text);
    const after = await readDocument(dataDir);
    assert.equal(Boolean(after.workspaces?.[owner.workspace.id]), true);
    assert.equal((after.workspaces[owner.workspace.id].content.campaigns || []).some(item => item.id === "camp-owner-keep"), true);
    assert.equal((after.shared?.authUsers || []).some(user => user.id === owner.user.id && !user.deletedAt), true);
  } finally {
    await stopChild(app.child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("retention processes each workspace as its owner even when a member is listed first", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-retention-owner-"));
  const app = await startApp(dataDir);
  try {
    const owner = await signup(app.base, `barton.cory.m+retention-owner-${Date.now()}@gmail.com`);
    const member = await signup(app.base, `barton.cory.m+retention-member-${Date.now()}@gmail.com`);
    await patchWorkspace(dataDir, owner.workspace.id, {
      campaigns: [{
        id: "camp-retention-owner",
        title: "Owner retention campaign",
        brief: "Keep this campaign",
        workspaceId: owner.workspace.id,
        ownerUserId: owner.user.id
      }],
      connectedAccounts: [{
        id: "acct-retention-owner",
        platform: "instagram",
        oauthProvider: "instagram",
        status: "connected",
        providerAccountId: "owner-retention-ig",
        workspaceId: owner.workspace.id,
        ownerUserId: owner.user.id
      }],
      responseEvents: [{
        id: "evt-retention-old",
        provider: "instagram",
        platform: "instagram",
        providerEventId: "retention-old",
        body: "Expired owner event",
        observedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(),
        workspaceId: owner.workspace.id,
        ownerUserId: owner.user.id
      }]
    });
    const document = await readDocument(dataDir);
    const memberUser = (document.shared?.authUsers || []).find(user => user.id === member.user.id);
    const ownerUser = (document.shared?.authUsers || []).find(user => user.id === owner.user.id);
    assert.ok(memberUser && ownerUser);
    memberUser.workspaceId = owner.workspace.id;
    document.shared.authUsers = [memberUser, ownerUser, ...(document.shared.authUsers || []).filter(user => user.id !== member.user.id && user.id !== owner.user.id)];
    await writeFile(path.join(dataDir, "model.json"), `${JSON.stringify(document)}\n`);

    const cron = await fetch(`${app.base}/api/cron/workers`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const cronBody = await cron.json();
    assert.equal([200, 503].includes(cron.status), true, JSON.stringify(cronBody) + app.output.text);
    assert.equal(cronBody.complianceRetention?.skipped, false);

    const after = await readDocument(dataDir);
    const ownerWorkspace = (after.shared?.workspaces || []).find(workspace => workspace.id === owner.workspace.id);
    assert.equal(ownerWorkspace?.ownerUserId, owner.user.id);
    assert.equal((after.workspaces[owner.workspace.id].content.campaigns || []).some(item => item.id === "camp-retention-owner"), true);
    assert.equal((after.workspaces[owner.workspace.id].content.connectedAccounts || []).some(item => item.id === "acct-retention-owner" && item.status === "connected"), true);
    assert.equal((after.workspaces[owner.workspace.id].content.responseEvents || []).some(item => item.providerEventId === "retention-old"), false);
    assert.equal((after.shared?.authUsers || [])[0]?.id, member.user.id);
    assert.notEqual((after.shared?.authUsers || []).find(user => user.id === member.user.id)?.role, "owner");

    const throttled = await fetch(`${app.base}/api/cron/workers`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const throttledBody = await throttled.json();
    assert.equal(throttledBody.complianceRetention?.skipped, true);
    assert.equal(throttledBody.complianceRetention?.reason, "hourly_throttle");

    const serverSource = await readFile(new URL("./server.mjs", import.meta.url), "utf8");
    const retentionStart = serverSource.indexOf("async function runComplianceRetentionMaintenance(");
    const retentionEnd = serverSource.indexOf("async function persistMetaSignedRequestDisconnect(", retentionStart);
    const retentionFn = serverSource.slice(retentionStart, retentionEnd);
    assert.match(retentionFn, /complianceRetentionWorkspaceOwners/);
    assert.match(retentionFn, /refreshYouTubeAccount\(workspaceModel, account, owner\)/);
    assert.match(retentionFn, /saveModelForUser\(workspaceModel, owner\)/);
    assert.doesNotMatch(retentionFn, /for \(const user of users\)/);
  } finally {
    await stopChild(app.child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("POST /api/model cannot inject a future complianceRetentionRanAt", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-retention-tamper-"));
  const app = await startApp(dataDir);
  try {
    const session = await signup(app.base, `barton.cory.m+retention-tamper-${Date.now()}@gmail.com`);
    const headers = { Authorization: `Bearer ${session.session.token}`, "Content-Type": "application/json" };
    const cron = await fetch(`${app.base}/api/cron/workers`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal([200, 503].includes(cron.status), true, await cron.text() + app.output.text);
    const before = await readDocument(dataDir);
    const trustedRanAt = before.shared?.complianceRetentionRanAt;
    assert.ok(trustedRanAt);

    const loaded = await fetch(`${app.base}/api/model`, { headers });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody) + app.output.text);
    const forged = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        operationId: `retention-tamper-${Date.now()}`,
        expectedRevision: loadedBody.persistence?.revision,
        kind: "model-save",
        request: {
          ...loadedBody,
          complianceRetentionRanAt: "2099-01-01T00:00:00.000Z"
        }
      })
    });
    const forgedBody = await forged.json();
    assert.equal(forged.status, 200, JSON.stringify(forgedBody) + app.output.text);
    const after = await readDocument(dataDir);
    assert.equal(after.shared?.complianceRetentionRanAt, trustedRanAt);
    assert.notEqual(after.shared?.complianceRetentionRanAt, "2099-01-01T00:00:00.000Z");
  } finally {
    await stopChild(app.child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

const HOSTED_API_KEY = "compliance-hosted-retention-key";
const HOSTED_WORKER_SECRET = "compliance-hosted-worker-secret";

function hostedJson(res, status, body = null) {
  const value = body === null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(value)
  });
  res.end(value);
}

async function hostedReadJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return null;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function hostedTable(state, table) {
  if (!state.tables.has(table)) state.tables.set(table, []);
  return state.tables.get(table);
}

function hostedFilterMatches(row, field, expression) {
  const value = row?.[field];
  if (expression.startsWith("eq.")) return String(value ?? "") === expression.slice(3);
  if (expression.startsWith("in.(") && expression.endsWith(")")) {
    const accepted = expression.slice(4, -1).split(",").map(item => item.replace(/^"|"$/g, ""));
    return accepted.includes(String(value ?? ""));
  }
  return true;
}

function hostedFilteredRows(rows, url) {
  const controls = new Set(["select", "order", "limit", "offset", "on_conflict"]);
  const filtered = rows.filter(row => {
    for (const [field, expression] of url.searchParams.entries()) {
      if (controls.has(field) || field === "or") continue;
      if (!hostedFilterMatches(row, field, expression)) return false;
    }
    return true;
  });
  const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
  const limit = Math.max(0, Number(url.searchParams.get("limit") || filtered.length));
  return filtered.slice(offset, offset + limit);
}

function hostedUpsertRows(state, table, input, url) {
  const rows = hostedTable(state, table);
  const incoming = Array.isArray(input) ? input : [input];
  const conflict = (url.searchParams.get("on_conflict") || (table === "app_state" || table === "workspace_models" ? (table === "app_state" ? "id" : "workspace_id") : "id"))
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  const saved = [];
  for (const value of incoming.filter(Boolean)) {
    const next = { ...value, id: value.id || crypto.randomUUID() };
    const index = conflict.length
      ? rows.findIndex(row => conflict.every(key => String(row?.[key] ?? "") === String(next?.[key] ?? "")))
      : -1;
    if (index >= 0) {
      rows[index] = { ...rows[index], ...next };
      saved.push(rows[index]);
    } else {
      rows.push(next);
      saved.push(next);
    }
  }
  return saved;
}

function createHostedMockSupabase() {
  const state = { authUsers: new Map(), accessTokens: new Map(), tables: new Map() };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.headers.apikey !== HOSTED_API_KEY) return hostedJson(res, 401, { message: "Contract API key required." });
      if (url.pathname === "/auth/v1/signup" && req.method === "POST") {
        const body = await hostedReadJson(req);
        const email = String(body?.email || "").trim().toLowerCase();
        const user = {
          id: crypto.randomUUID(),
          email,
          password: String(body?.password || ""),
          name: String(body?.data?.name || "Hosted tester"),
          confirmedAt: new Date().toISOString(),
          accessToken: `hosted-access-${crypto.randomBytes(18).toString("base64url")}`,
          refreshToken: `hosted-refresh-${crypto.randomBytes(18).toString("base64url")}`
        };
        state.authUsers.set(email, user);
        state.accessTokens.set(user.accessToken, user.id);
        return hostedJson(res, 200, {
          access_token: user.accessToken,
          refresh_token: user.refreshToken,
          expires_in: 3600,
          token_type: "bearer",
          user: {
            id: user.id,
            email: user.email,
            email_confirmed_at: user.confirmedAt,
            confirmed_at: user.confirmedAt,
            user_metadata: { name: user.name }
          }
        });
      }
      if (url.pathname === "/auth/v1/user" && req.method === "GET") {
        const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
        const userId = state.accessTokens.get(token);
        const user = [...state.authUsers.values()].find(item => item.id === userId);
        if (!user) return hostedJson(res, 401, { message: "Invalid session." });
        return hostedJson(res, 200, {
          id: user.id,
          email: user.email,
          email_confirmed_at: user.confirmedAt,
          confirmed_at: user.confirmedAt,
          user_metadata: { name: user.name }
        });
      }
      if (url.pathname === "/rest/v1/rpc/social_cues_claim_auth_rate_limit" && req.method === "POST") {
        await hostedReadJson(req);
        return hostedJson(res, 200, [{ allowed: true, remaining: 20, retry_after_seconds: 0 }]);
      }
      if (url.pathname.startsWith("/rest/v1/")) {
        const table = url.pathname.slice("/rest/v1/".length).split("/")[0];
        const rows = hostedTable(state, table);
        if (req.method === "GET") return hostedJson(res, 200, hostedFilteredRows(rows, url));
        if (req.method === "POST") {
          const body = await hostedReadJson(req);
          return hostedJson(res, 201, hostedUpsertRows(state, table, body, url));
        }
        if (req.method === "PATCH") {
          const body = await hostedReadJson(req);
          const matches = new Set(hostedFilteredRows(rows, url));
          const updated = [];
          rows.forEach((row, index) => {
            if (!matches.has(row)) return;
            rows[index] = { ...row, ...body };
            updated.push(rows[index]);
          });
          return hostedJson(res, 200, updated);
        }
        if (req.method === "DELETE") {
          const matches = new Set(hostedFilteredRows(rows, url));
          state.tables.set(table, rows.filter(row => !matches.has(row)));
          return hostedJson(res, 204);
        }
      }
      return hostedJson(res, 404, { message: "Mock route not implemented." });
    } catch (error) {
      return hostedJson(res, 500, { message: String(error?.message || "mock failure") });
    }
  });
  return { server, state };
}

async function startHostedApp(dataDir, mockBaseUrl) {
  const port = await availablePort();
  const guardPath = path.join(dataDir, `guard-${port}.mjs`);
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    throw new Error("External HTTP request blocked: " + target.href);
  }
  return originalFetch(input, init);
};
`);
  const output = { text: "" };
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: path.dirname(new URL(import.meta.url).pathname),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      VERCEL: "1",
      AUTH_PROVIDER: "supabase",
      SUPABASE_ENABLED: "true",
      SUPABASE_URL: mockBaseUrl,
      SUPABASE_ANON_KEY: HOSTED_API_KEY,
      SUPABASE_SECRET_KEY: HOSTED_API_KEY,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      WORKER_SECRET: HOSTED_WORKER_SECRET,
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+hosted-retention-owner@gmail.com,barton.cory.m+hosted-retention-member@gmail.com",
      SOCIAL_CUES_PROMO_CODES: "[]"
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const base = `http://127.0.0.1:${port}`;
  await waitForServer(base, child, () => output.text);
  return { base, child, output };
}

async function hostedSignup(base, email) {
  const response = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://socialcuesapp.com" },
    body: JSON.stringify({
      name: "Hosted Retention User",
      email,
      password: "compliance-hosted-password-2026",
      workspaceName: "Hosted Retention Workspace",
      device: { deviceId: `device-${email}` }
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

test("hosted retention skips an invited member who still owns an earlier workspace row", async () => {
  const mock = createHostedMockSupabase();
  mock.server.listen(0, "127.0.0.1");
  await once(mock.server, "listening");
  const mockAddress = mock.server.address();
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-hosted-retention-"));
  const app = await startHostedApp(dataDir, `http://127.0.0.1:${mockAddress.port}`);
  try {
    const owner = await hostedSignup(app.base, "barton.cory.m+hosted-retention-owner@gmail.com");
    const member = await hostedSignup(app.base, "barton.cory.m+hosted-retention-member@gmail.com");
    const ownerId = owner.user?.id || owner.user?.supabaseUserId;
    const memberId = member.user?.id || member.user?.supabaseUserId;
    const ownerWorkspaceId = owner.workspace?.id || owner.user?.workspaceId;
    const memberWorkspaceId = member.workspace?.id || member.user?.workspaceId;
    assert.ok(ownerId && memberId && ownerWorkspaceId && memberWorkspaceId);

    const registryRow = hostedTable(mock.state, "app_state").find(row => row.id === "primary");
    assert.ok(registryRow?.model);
    const memberUser = (registryRow.model.authUsers || []).find(user => String(user.id) === String(memberId) || String(user.supabaseUserId) === String(memberId));
    assert.ok(memberUser);
    memberUser.workspaceId = ownerWorkspaceId;

    const workspaces = hostedTable(mock.state, "workspaces");
    const memberWorkspace = workspaces.find(row => String(row.id) === String(memberWorkspaceId));
    const ownerWorkspace = workspaces.find(row => String(row.id) === String(ownerWorkspaceId));
    assert.ok(memberWorkspace && ownerWorkspace);
    mock.state.tables.set("workspaces", [memberWorkspace, ownerWorkspace, ...workspaces.filter(row => row !== memberWorkspace && row !== ownerWorkspace)]);

    const ownerModelRow = hostedTable(mock.state, "workspace_models").find(row => String(row.workspace_id) === String(ownerWorkspaceId));
    assert.ok(ownerModelRow?.model);
    ownerModelRow.model.campaigns = [{
      id: "camp-hosted-owner",
      title: "Hosted owner campaign",
      brief: "Keep this campaign",
      workspaceId: ownerWorkspaceId,
      ownerUserId: ownerId
    }];
    ownerModelRow.model.connectedAccounts = [{
      id: "acct-hosted-owner",
      platform: "instagram",
      oauthProvider: "instagram",
      status: "connected",
      providerAccountId: "hosted-owner-ig",
      workspaceId: ownerWorkspaceId,
      ownerUserId: ownerId
    }];

    const cron = await fetch(`${app.base}/api/cron/workers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${HOSTED_WORKER_SECRET}`, "Content-Type": "application/json", Origin: "https://socialcuesapp.com" },
      body: "{}"
    });
    const cronBody = await cron.json();
    assert.equal([200, 503].includes(cron.status), true, JSON.stringify(cronBody) + app.output.text);

    const afterOwnerWorkspace = hostedTable(mock.state, "workspaces").find(row => String(row.id) === String(ownerWorkspaceId));
    const afterMemberWorkspace = hostedTable(mock.state, "workspaces").find(row => String(row.id) === String(memberWorkspaceId));
    assert.equal(String(afterOwnerWorkspace?.owner_user_id), String(ownerId));
    assert.equal(String(afterMemberWorkspace?.owner_user_id), String(memberId));
    const afterOwnerModel = hostedTable(mock.state, "workspace_models").find(row => String(row.workspace_id) === String(ownerWorkspaceId));
    assert.equal((afterOwnerModel?.model?.campaigns || []).some(item => item.id === "camp-hosted-owner"), true);
    assert.equal((afterOwnerModel?.model?.connectedAccounts || []).some(item => item.id === "acct-hosted-owner" && item.status === "connected"), true);
    const memberRows = hostedTable(mock.state, "workspace_members").filter(row => String(row.workspace_id) === String(ownerWorkspaceId) && String(row.user_id) === String(memberId));
    assert.equal(memberRows.some(row => String(row.role || "").toLowerCase() === "owner"), false);
  } finally {
    await stopChild(app.child);
    mock.server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
