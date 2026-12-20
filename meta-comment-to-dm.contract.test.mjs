// Native Meta / Instagram Comment-to-DM contract checks.
// Runs the real Social Cues server with a fake Graph API. Does not call Meta, Instagram, or ManyChat.
// Run from the repository root: node --test meta-comment-to-dm.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildPrivateReplyRequest,
  commentWithinPrivateReplyWindow,
  extractCommentEvents,
  keywordMatches,
  previewCommentToDmRule,
  verifyMetaHubSignature
} from "./meta-comment-to-dm.mjs";

const ENCRYPTION_KEY = "comment-to-dm-test-encryption-key";
const SESSION_SECRET = "comment-to-dm-test-session-secret";
const SIGNING_SECRET = "comment-to-dm-webhook-signing-secret";
const IG_USER_ID = "17841400000000001";
const IG_APP_SCOPED_ID = "17840000000000099";
const IG_PAGE_LINKED_ID = "17841400000000077";
const PAGE_ID = "109876543210987";
const ACCESS_TOKEN = "synthetic-comment-to-dm-access-token";

function encryptCredential(value, keyMaterial = ENCRYPTION_KEY) {
  const key = crypto.createHash("sha256").update(keyMaterial).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return {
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

function signBody(raw, secret = SIGNING_SECRET) {
  return `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`;
}

function startGraphMock({ meShape = "flat" } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }
    calls.push({ method: req.method, url: req.url, body, authorization: req.headers.authorization || "" });
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "GET" && String(req.url || "").includes("/me")) {
      const profile = { id: IG_APP_SCOPED_ID, user_id: IG_USER_ID, username: "legacyig" };
      res.end(JSON.stringify(meShape === "data" ? { data: [profile] } : profile));
      return;
    }
    res.end(JSON.stringify({ message_id: `mid-${calls.length}`, recipient_id: "commenter" }));
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        calls,
        base: `http://127.0.0.1:${address.port}`,
        close: () => new Promise(done => server.close(done))
      });
    });
  });
}

async function startApp({ dataDir, graphBase, facebookGraphBase = graphBase, instagramGraphBase = graphBase }) {
  const port = await availablePort();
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
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      WEBHOOK_VERIFY_TOKEN: "comment-to-dm-verify",
      WEBHOOK_SIGNING_SECRET: SIGNING_SECRET,
      META_APP_ID: "comment-to-dm-meta-app",
      META_APP_SECRET: SIGNING_SECRET,
      INSTAGRAM_APP_ID: "comment-to-dm-ig-app",
      INSTAGRAM_APP_SECRET: SIGNING_SECRET,
      META_GRAPH_API_BASE_URL: facebookGraphBase,
      INSTAGRAM_GRAPH_API_BASE_URL: instagramGraphBase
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
      name: "Comment DM Owner",
      email,
      password: "comment-to-dm-password-1",
      workspaceName: "Comment DM Workspace"
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

function injectConnectedAccounts(document, user) {
  const workspaceId = user.workspace.id;
  const ownerUserId = user.user.id;
  const accounts = [
    {
      id: `acct-instagram-${IG_USER_ID}`,
      platform: "instagram",
      oauthProvider: "instagram",
      providerAccountId: IG_USER_ID,
      name: "Comment DM Instagram",
      displayName: "Comment DM Instagram",
      handle: "@commentdm",
      status: "connected",
      connectedAt: new Date().toISOString(),
      credential: encryptCredential(ACCESS_TOKEN),
      scopes: ["instagram_business_manage_comments", "instagram_business_manage_messages"],
      ownerUserId,
      workspaceId
    },
    {
      id: `acct-facebook-${PAGE_ID}`,
      platform: "facebook",
      oauthProvider: "meta",
      providerAccountId: PAGE_ID,
      name: "Comment DM Page",
      displayName: "Comment DM Page",
      handle: "commentdmpage",
      status: "connected",
      connectedAt: new Date().toISOString(),
      credential: encryptCredential(ACCESS_TOKEN),
      scopes: ["pages_messaging", "pages_manage_metadata"],
      ownerUserId,
      workspaceId
    },
    {
      id: "acct-manychat-legacy",
      platform: "manychat",
      oauthProvider: "manychat",
      providerAccountId: "1234567890",
      name: "Legacy ManyChat",
      status: "connected",
      ownerUserId,
      workspaceId
    }
  ];
  const workspaceEntry = document.workspaces?.[workspaceId];
  if (workspaceEntry?.content) {
    workspaceEntry.content.connectedAccounts = accounts;
  } else if (document.workspaces?.[workspaceId]) {
    document.workspaces[workspaceId].connectedAccounts = accounts;
  } else {
    document.connectedAccounts = [...(document.connectedAccounts || []), ...accounts];
    document.integrations = { ...(document.integrations || {}), manychat: "Legacy ManyChat connected" };
  }
  return document;
}

test("keyword matching, Private Reply payload, 7-day window, and signature helper stay deterministic", () => {
  assert.equal(keywordMatches("Please send the GUIDE", { keywords: ["guide"], matchMode: "contains" }), true);
  assert.equal(keywordMatches("GUIDE", { keywords: ["guide"], matchMode: "exact" }), true);
  assert.equal(keywordMatches("Need a guidebook", { keywords: ["guide"], matchMode: "exact" }), false);
  assert.equal(keywordMatches("hello", { keywords: ["guide"], matchMode: "contains" }), false);
  const preview = previewCommentToDmRule({
    keywords: ["guide"],
    matchMode: "contains",
    dmTemplate: "Hey {{username}}, here is the guide.",
    targetPlatform: "instagram"
  }, { text: "Can I get the guide?", commentId: "c-1", targetAccountId: IG_USER_ID });
  assert.equal(preview.matched, true);
  assert.equal(preview.privateReply.body.recipient.comment_id, "c-1");
  assert.equal(preview.privateReply.pathname, `/${IG_USER_ID}/messages`);
  const payload = buildPrivateReplyRequest({ platform: "facebook", targetAccountId: PAGE_ID, commentId: "fb-1" }, "Thanks");
  assert.deepEqual(payload.body.recipient, { comment_id: "fb-1" });
  assert.equal(commentWithinPrivateReplyWindow({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() }), false);
  const events = extractCommentEvents({
    object: "instagram",
    entry: [{ id: IG_USER_ID, changes: [{ field: "comments", value: { id: "c-9", text: "guide please", from: { id: "u1", username: "lee" } } }] }]
  });
  assert.equal(events[0].commentId, "c-9");
  const raw = '{"object":"instagram"}';
  assert.equal(verifyMetaHubSignature(raw, "", [SIGNING_SECRET]).ok, false);
  assert.equal(verifyMetaHubSignature(raw, signBody(raw), [SIGNING_SECRET]).ok, true);
  assert.equal(verifyMetaHubSignature(raw, "sha256=deadbeef", [SIGNING_SECRET]).ok, false);
});

test("Comment-to-DM rules, signed webhooks, dedupe, rate guards, and legacy ManyChat records stay workspace-safe", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "comment-to-dm-"));
  const facebookGraph = await startGraphMock();
  const instagramGraph = await startGraphMock();
  let app = await startApp({ dataDir, facebookGraphBase: facebookGraph.base, instagramGraphBase: instagramGraph.base });
  try {
    const unsigned = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ object: "instagram", entry: [] })
    });
    assert.equal(unsigned.status, 401);
    const badSig = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": "sha256=00" },
      body: JSON.stringify({ object: "instagram", entry: [] })
    });
    assert.equal(badSig.status, 401);

    const session = await signup(app.base, `barton.cory.m+comment-dm-${Date.now()}@gmail.com`);
    const token = session.session.token;
    await stopChild(app.child);
    const modelPath = path.join(dataDir, "model.json");
    const document = JSON.parse(await readFile(modelPath, "utf8"));
    await writeFile(modelPath, `${JSON.stringify(injectConnectedAccounts(document, session))}\n`);
    app = await startApp({ dataDir, facebookGraphBase: facebookGraph.base, instagramGraphBase: instagramGraph.base });

    const login = await fetch(`${app.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: session.user.email, password: "comment-to-dm-password-1" })
    });
    const loginBody = await login.json();
    assert.equal(login.status, 200, JSON.stringify(loginBody));
    const auth = { Authorization: `Bearer ${loginBody.session.token}` };

    const loaded = await fetch(`${app.base}/api/model`, { headers: auth });
    const loadedBody = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(loadedBody));
    assert.equal(Array.isArray(loadedBody.connectedAccounts), true);
    assert.equal(loadedBody.ok !== false, true);

    const created = await fetch(`${app.base}/api/comment-to-dm/rules`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Guide replies",
        keywords: ["guide"],
        matchMode: "contains",
        dmTemplate: "Hey {{username}}, here is the guide.",
        publicReply: "Sent you a DM.",
        status: "active",
        targetPlatform: "instagram",
        targetAccountId: IG_USER_ID
      })
    });
    const createdBody = await created.json();
    assert.equal(created.status, 200, JSON.stringify(createdBody));
    assert.equal(createdBody.rule.keywords[0], "guide");

    const preview = await fetch(`${app.base}/api/comment-to-dm/preview`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        ruleId: createdBody.rule.id,
        comment: { text: "Need the GUIDE", commentId: "preview-comment", platform: "instagram", targetAccountId: IG_USER_ID }
      })
    });
    const previewBody = await preview.json();
    assert.equal(preview.status, 200, JSON.stringify(previewBody));
    assert.equal(previewBody.dryRun, true);
    assert.equal(previewBody.preview.privateReply.body.recipient.comment_id, "preview-comment");
    assert.equal(facebookGraph.calls.length + instagramGraph.calls.length, 0);

    const commentPayload = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        time: Math.floor(Date.now() / 1000),
        changes: [{
          field: "comments",
          value: {
            id: "ig-comment-1",
            text: "Please send the guide",
            from: { id: "commenter-1", username: "lee" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const raw = JSON.stringify(commentPayload);
    const webhook = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(raw) },
      body: raw
    });
    const webhookBody = await webhook.json();
    assert.equal(webhook.status, 200, JSON.stringify(webhookBody));
    assert.equal(instagramGraph.calls.length >= 1, true);
    assert.equal(facebookGraph.calls.length, 0);
    const privateReply = instagramGraph.calls.find(call => String(call.url).includes("/messages"));
    assert.ok(privateReply, JSON.stringify(instagramGraph.calls));
    assert.equal(privateReply.body.recipient.comment_id, "ig-comment-1");
    const callsAfterFirst = instagramGraph.calls.length;

    const replayRaw = JSON.stringify({
      ...commentPayload,
      entry: [{
        ...commentPayload.entry[0],
        changes: [{
          field: "live_comments",
          value: commentPayload.entry[0].changes[0].value
        }]
      }]
    });
    const replay = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(replayRaw) },
      body: replayRaw
    });
    assert.equal(replay.status, 200);
    assert.equal(instagramGraph.calls.length, callsAfterFirst);

    const stalePayload = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-comment-stale",
            text: "guide please",
            from: { id: "commenter-2", username: "stale" },
            created_time: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
          }
        }]
      }]
    };
    const staleRaw = JSON.stringify(stalePayload);
    const stale = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(staleRaw) },
      body: staleRaw
    });
    const staleBody = await stale.json();
    assert.equal(stale.status, 200, JSON.stringify(staleBody));
    assert.equal(instagramGraph.calls.length, callsAfterFirst);
    assert.equal((staleBody.commentToDm?.dispatches || []).some(item => item.skipped === "outside-7-day-window"), true);

    const model = await (await fetch(`${app.base}/api/model`, { headers: auth })).json();
    const forged = {
      operationId: `forge-${Date.now()}`,
      kind: "model-save",
      expectedRevision: model.persistence.revision,
      request: {
        ...model,
        commentToDmRuntime: {
          processedCommentIds: [],
          hourly: { windowStartedAt: new Date().toISOString(), used: 0 },
          daily: { windowStartedAt: new Date().toISOString(), used: 0 }
        }
      }
    };
    const forgedSave = await fetch(`${app.base}/api/model`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(forged)
    });
    assert.equal(forgedSave.status, 200, await forgedSave.text());
    const afterForge = await (await fetch(`${app.base}/api/comment-to-dm/rules`, { headers: auth })).json();
    assert.equal(afterForge.runtime.processedCommentCount >= 1, true);
    assert.equal(afterForge.runtime.dailyUsed >= 1, true);

    const facebookPayload = {
      object: "page",
      entry: [{
        id: PAGE_ID,
        changes: [{
          field: "feed",
          value: {
            item: "comment",
            verb: "add",
            comment_id: "fb-comment-1",
            message: "guide",
            from: { id: "fb-user", name: "Pat" },
            created_time: Math.floor(Date.now() / 1000)
          }
        }]
      }]
    };
    await fetch(`${app.base}/api/comment-to-dm/rules`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Page guide",
        keywords: ["guide"],
        matchMode: "exact",
        dmTemplate: "Thanks Pat",
        status: "active",
        targetPlatform: "facebook",
        targetAccountId: PAGE_ID
      })
    });
    const facebookRaw = JSON.stringify(facebookPayload);
    const facebookWebhook = await fetch(`${app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(facebookRaw) },
      body: facebookRaw
    });
    assert.equal(facebookWebhook.status, 200, await facebookWebhook.text());
    const pageReply = facebookGraph.calls.find(call => String(call.url).includes(`/${PAGE_ID}/messages`));
    assert.ok(pageReply, JSON.stringify(facebookGraph.calls));
    assert.equal(pageReply.body.recipient.comment_id, "fb-comment-1");
    assert.equal(instagramGraph.calls.some(call => String(call.url).includes(`/${PAGE_ID}/messages`)), false);
  } finally {
    await stopChild(app.child);
    await facebookGraph.close();
    await instagramGraph.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

async function bootWorkspaceWithAccounts(accountsForUser, { meShape = "flat" } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "comment-to-dm-route-"));
  const facebookGraph = await startGraphMock();
  const instagramGraph = await startGraphMock({ meShape });
  let app = await startApp({ dataDir, facebookGraphBase: facebookGraph.base, instagramGraphBase: instagramGraph.base });
  const session = await signup(app.base, `barton.cory.m+comment-dm-route-${Date.now()}@gmail.com`);
  await stopChild(app.child);
  const modelPath = path.join(dataDir, "model.json");
  const document = JSON.parse(await readFile(modelPath, "utf8"));
  const workspaceId = session.workspace.id;
  document.workspaces[workspaceId].content.connectedAccounts = accountsForUser(session);
  await writeFile(modelPath, `${JSON.stringify(document)}\n`);
  app = await startApp({ dataDir, facebookGraphBase: facebookGraph.base, instagramGraphBase: instagramGraph.base });
  const login = await fetch(`${app.base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: session.user.email, password: "comment-to-dm-password-1" })
  });
  const loginBody = await login.json();
  assert.equal(login.status, 200, JSON.stringify(loginBody));
  return {
    app,
    facebookGraph,
    instagramGraph,
    auth: { Authorization: `Bearer ${loginBody.session.token}` },
    async close() {
      await stopChild(app.child);
      await facebookGraph.close();
      await instagramGraph.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  };
}

test("Instagram Login webhook entry.id matches stored professional user_id and replies on graph.instagram.com", async () => {
  const ctx = await bootWorkspaceWithAccounts(session => ([{
    id: `acct-instagram-${IG_APP_SCOPED_ID}`,
    platform: "instagram",
    oauthProvider: "instagram",
    providerAccountId: IG_APP_SCOPED_ID,
    instagramUserId: IG_USER_ID,
    profile: {
      appScopedId: IG_APP_SCOPED_ID,
      id: IG_APP_SCOPED_ID,
      userId: IG_USER_ID,
      user_id: IG_USER_ID,
      instagramProfessionalId: IG_USER_ID
    },
    name: "Scoped Instagram",
    status: "connected",
    connectedAt: new Date().toISOString(),
    credential: encryptCredential(ACCESS_TOKEN),
    scopes: ["instagram_business_manage_comments", "instagram_business_manage_messages"],
    ownerUserId: session.user.id,
    workspaceId: session.workspace.id
  }]));
  try {
    const created = await fetch(`${ctx.app.base}/api/comment-to-dm/rules`, {
      method: "POST",
      headers: { ...ctx.auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Professional ID rule",
        keywords: ["guide"],
        matchMode: "contains",
        dmTemplate: "Here is the guide.",
        status: "active",
        targetPlatform: "instagram",
        targetAccountId: IG_USER_ID
      })
    });
    assert.equal(created.status, 200, await created.text());
    const payload = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-professional-comment-1",
            text: "guide please",
            from: { id: "commenter-pro", username: "lee" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const raw = JSON.stringify(payload);
    const webhook = await fetch(`${ctx.app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(raw) },
      body: raw
    });
    const body = await webhook.json();
    assert.equal(webhook.status, 200, JSON.stringify(body));
    assert.equal((body.commentToDm?.dispatches || []).some(item => item.sent === true), true, JSON.stringify(body));
    assert.equal(ctx.instagramGraph.calls.length >= 1, true, JSON.stringify(ctx.instagramGraph.calls));
    assert.equal(ctx.facebookGraph.calls.length, 0, JSON.stringify(ctx.facebookGraph.calls));
    assert.equal(ctx.instagramGraph.calls[0].body.recipient.comment_id, "ig-professional-comment-1");
  } finally {
    await ctx.close();
  }
});

test("Page-linked Instagram Private Reply and public comment reply both use graph.facebook.com", async () => {
  const ctx = await bootWorkspaceWithAccounts(session => ([{
    id: `acct-instagram-${IG_PAGE_LINKED_ID}`,
    platform: "instagram",
    oauthProvider: "meta",
    providerAccountId: IG_PAGE_LINKED_ID,
    instagramUserId: IG_PAGE_LINKED_ID,
    pageId: PAGE_ID,
    name: "Page-linked Instagram",
    status: "connected",
    connectedAt: new Date().toISOString(),
    credential: encryptCredential(ACCESS_TOKEN),
    scopes: ["pages_messaging", "instagram_manage_messages"],
    ownerUserId: session.user.id,
    workspaceId: session.workspace.id
  }]));
  try {
    const created = await fetch(`${ctx.app.base}/api/comment-to-dm/rules`, {
      method: "POST",
      headers: { ...ctx.auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Page linked IG rule",
        keywords: ["guide"],
        matchMode: "contains",
        dmTemplate: "Sent from the Page token.",
        publicReply: "Check your DMs.",
        status: "active",
        targetPlatform: "instagram",
        targetAccountId: IG_PAGE_LINKED_ID
      })
    });
    assert.equal(created.status, 200, await created.text());
    const payload = {
      object: "instagram",
      entry: [{
        id: IG_PAGE_LINKED_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-page-comment-1",
            text: "guide please",
            from: { id: "commenter-page", username: "pat" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const raw = JSON.stringify(payload);
    const webhook = await fetch(`${ctx.app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(raw) },
      body: raw
    });
    const body = await webhook.json();
    assert.equal(webhook.status, 200, JSON.stringify(body));
    assert.equal(ctx.facebookGraph.calls.some(call => String(call.url).includes("/messages") && call.body?.recipient?.comment_id === "ig-page-comment-1"), true, JSON.stringify(ctx.facebookGraph.calls));
    assert.equal(ctx.facebookGraph.calls.some(call => String(call.url).includes("/ig-page-comment-1/replies")), true, JSON.stringify(ctx.facebookGraph.calls));
    assert.equal(ctx.instagramGraph.calls.length, 0, JSON.stringify(ctx.instagramGraph.calls));
  } finally {
    await ctx.close();
  }
});

test("legacy Instagram Login account with only app-scoped id resolves user_id via /me, persists it, and replies on graph.instagram.com", async () => {
  const ctx = await bootWorkspaceWithAccounts(session => ([{
    id: `acct-instagram-${IG_APP_SCOPED_ID}`,
    platform: "instagram",
    oauthProvider: "instagram",
    providerAccountId: IG_APP_SCOPED_ID,
    name: "Legacy Instagram Login",
    status: "connected",
    connectedAt: new Date().toISOString(),
    credential: encryptCredential(ACCESS_TOKEN),
    scopes: ["instagram_business_manage_comments", "instagram_business_manage_messages"],
    ownerUserId: session.user.id,
    workspaceId: session.workspace.id
  }]));
  try {
    const created = await fetch(`${ctx.app.base}/api/comment-to-dm/rules`, {
      method: "POST",
      headers: { ...ctx.auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Legacy Instagram rule",
        keywords: ["guide"],
        matchMode: "contains",
        dmTemplate: "Here is the guide.",
        status: "active",
        targetPlatform: "instagram",
        targetAccountId: IG_USER_ID
      })
    });
    assert.equal(created.status, 200, await created.text());
    const payload = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-legacy-comment-1",
            text: "guide please",
            from: { id: "commenter-legacy", username: "sam" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const raw = JSON.stringify(payload);
    const webhook = await fetch(`${ctx.app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(raw) },
      body: raw
    });
    const body = await webhook.json();
    assert.equal(webhook.status, 200, JSON.stringify(body));
    assert.equal((body.commentToDm?.dispatches || []).some(item => item.sent === true), true, JSON.stringify(body));
    const meCalls = ctx.instagramGraph.calls.filter(call => call.method === "GET" && String(call.url).includes("/me"));
    assert.equal(meCalls.length, 1, JSON.stringify(ctx.instagramGraph.calls));
    assert.match(String(meCalls[0].url), /fields=user_id/);
    const privateReply = ctx.instagramGraph.calls.find(call => String(call.url).includes("/messages"));
    assert.ok(privateReply, JSON.stringify(ctx.instagramGraph.calls));
    assert.equal(privateReply.body.recipient.comment_id, "ig-legacy-comment-1");
    assert.equal(ctx.facebookGraph.calls.length, 0, JSON.stringify(ctx.facebookGraph.calls));

    const model = await (await fetch(`${ctx.app.base}/api/model`, { headers: ctx.auth })).json();
    const account = (model.connectedAccounts || []).find(item => item.providerAccountId === IG_APP_SCOPED_ID);
    assert.ok(account, JSON.stringify(model.connectedAccounts));
    assert.equal(account.instagramUserId, IG_USER_ID);
    assert.equal(account.profile?.userId || account.profile?.user_id || account.profile?.instagramProfessionalId, IG_USER_ID);

    const followUp = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-legacy-comment-2",
            text: "guide please",
            from: { id: "commenter-legacy-2", username: "sam" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const followRaw = JSON.stringify(followUp);
    const followWebhook = await fetch(`${ctx.app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(followRaw) },
      body: followRaw
    });
    const followBody = await followWebhook.json();
    assert.equal(followWebhook.status, 200, JSON.stringify(followBody));
    assert.equal((followBody.commentToDm?.dispatches || []).some(item => item.sent === true), true, JSON.stringify(followBody));
    assert.equal(ctx.instagramGraph.calls.filter(call => call.method === "GET" && String(call.url).includes("/me")).length, 1, JSON.stringify(ctx.instagramGraph.calls));
  } finally {
    await ctx.close();
  }
});

test("legacy Instagram Login backfill accepts a data-wrapped /me user_id payload", async () => {
  const ctx = await bootWorkspaceWithAccounts(session => ([{
    id: `acct-instagram-${IG_APP_SCOPED_ID}`,
    platform: "instagram",
    oauthProvider: "instagram",
    providerAccountId: IG_APP_SCOPED_ID,
    name: "Legacy Instagram Login",
    status: "connected",
    connectedAt: new Date().toISOString(),
    credential: encryptCredential(ACCESS_TOKEN),
    scopes: ["instagram_business_manage_comments", "instagram_business_manage_messages"],
    ownerUserId: session.user.id,
    workspaceId: session.workspace.id
  }]), { meShape: "data" });
  try {
    const created = await fetch(`${ctx.app.base}/api/comment-to-dm/rules`, {
      method: "POST",
      headers: { ...ctx.auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Wrapped Instagram rule",
        keywords: ["guide"],
        matchMode: "contains",
        dmTemplate: "Here is the guide.",
        status: "active",
        targetPlatform: "instagram",
        targetAccountId: IG_USER_ID
      })
    });
    assert.equal(created.status, 200, await created.text());
    const payload = {
      object: "instagram",
      entry: [{
        id: IG_USER_ID,
        changes: [{
          field: "comments",
          value: {
            id: "ig-wrapped-comment-1",
            text: "guide please",
            from: { id: "commenter-wrapped", username: "sam" },
            created_time: new Date().toISOString()
          }
        }]
      }]
    };
    const raw = JSON.stringify(payload);
    const webhook = await fetch(`${ctx.app.base}/api/meta/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(raw) },
      body: raw
    });
    const body = await webhook.json();
    assert.equal(webhook.status, 200, JSON.stringify(body));
    assert.equal((body.commentToDm?.dispatches || []).some(item => item.sent === true), true, JSON.stringify(body));
    const meCalls = ctx.instagramGraph.calls.filter(call => call.method === "GET" && String(call.url).includes("/me"));
    assert.equal(meCalls.length, 1, JSON.stringify(ctx.instagramGraph.calls));
    const model = await (await fetch(`${ctx.app.base}/api/model`, { headers: ctx.auth })).json();
    const account = (model.connectedAccounts || []).find(item => item.providerAccountId === IG_APP_SCOPED_ID);
    assert.equal(account.instagramUserId, IG_USER_ID);
    assert.equal(account.profile?.userId || account.profile?.user_id || account.profile?.instagramProfessionalId, IG_USER_ID);
  } finally {
    await ctx.close();
  }
});

