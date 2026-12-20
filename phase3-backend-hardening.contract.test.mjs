// Phase 3 backend hardening checks for X, Patreon, Twitch, and YouTube.
// Runs the real Social Cues server against fake provider APIs.
// Run from the repository root: node --test phase3-backend-hardening.contract.test.mjs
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
const ENCRYPTION_KEY = "phase3-hardening-encryption-key";
const SESSION_SECRET = "phase3-hardening-session-secret";

function block(source, start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.ok(startAt >= 0 && endAt > startAt, `source block not found: ${start}`);
  return source.slice(startAt, endAt);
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

async function signup(base, label) {
  const response = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: `${label} Owner`,
      email: `barton.cory.m+phase3-${label}-${Date.now()}@gmail.com`,
      password: "phase3-hardening-password-2026",
      workspaceName: `${label} Workspace`
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return { token: body.session.token, userId: body.user.id, headers: { Authorization: `Bearer ${body.session.token}` } };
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

test("X readiness no longer requires unused X_BEARER_TOKEN and keeps PKCE refresh invariants", () => {
  const readiness = block(serverSource, 'provider: "x"', 'provider: "tiktok"');
  assert.match(readiness, /requiredEnv: \["X_CLIENT_ID", "X_CLIENT_SECRET"\]/);
  assert.doesNotMatch(readiness, /requiredEnv: \["X_CLIENT_ID", "X_CLIENT_SECRET", "X_BEARER_TOKEN"\]/);
  assert.match(serverSource, /optionalEnv: \["X_BEARER_TOKEN"\]/);
  assert.doesNotMatch(serverSource, /process\.env\.X_BEARER_TOKEN/);
  const start = block(serverSource, 'url.pathname === "/api/oauth/x/start"', 'url.pathname === "/api/oauth/x/callback"');
  assert.match(start, /codeChallenge\(verifier\)/);
  const refresh = block(serverSource, "async function refreshXAccount(", "async function refreshEtsyAccount(");
  assert.match(refresh, /xRefreshInFlight/);
  assert.match(refresh, /refreshXAccountUnlocked/);
  assert.equal(refresh.includes("delete account.credential"), false);
  assert.match(serverSource, /since_id/);
  assert.match(serverSource, /X_URL_POST_COST_USD = 0\.20/);
  assert.match(serverSource, /X_TEXT_POST_COST_USD = 0\.015/);
  assert.match(serverSource, /function xPublishGuard/);
  assert.match(serverSource, /function xReadGuard/);
  const sensitive = block(serverSource, "const sensitivePublicAccountKeys = new Set([", "function scrubPublicAccountValue(");
  assert.match(sensitive, /"xusage"/);
  const merge = block(serverSource, "function mergeServerOnlyAccountFields(", "function sameProviderAccountIdentity(");
  assert.match(merge, /merged\.xUsage = existing\.xUsage/);
  assert.match(merge, /delete merged\.xUsage/);
  assert.doesNotMatch(merge, /"webhookSecret", "xUsage"/);
});

test("Patreon webhook secrets are per-campaign and member identity fields are null-safe", () => {
  assert.match(serverSource, /function normalizePatreonMember/);
  assert.match(serverSource, /function verifyPatreonWebhookSignature/);
  assert.match(serverSource, /function patreonAccountWebhookSecret/);
  assert.match(serverSource, /url\.pathname === "\/api\/patreon\/webhook\/secret"/);
  assert.match(serverSource, /Hidden patron/);
  const members = block(serverSource, 'url.pathname === "/api/patreon/members"', 'url.pathname === "/api/patreon/posts"');
  assert.match(members, /normalizePatreonMember/);
  const webhook = block(serverSource, 'url.pathname === "/api/patreon/webhook"', 'url.pathname === "/api/linkedin/posts"');
  assert.match(webhook, /verifyPatreonWebhookSignature/);
  assert.match(serverSource, /createHmac\("md5"/);
});

test("Twitch Affiliate-only reads degrade without throwing", () => {
  assert.match(serverSource, /Channel is not a Twitch Affiliate\/Partner/);
  assert.match(serverSource, /function twitchAffiliateOnlyRead/);
  assert.match(serverSource, /url\.pathname === "\/api\/twitch\/subscriptions"/);
  assert.match(serverSource, /url\.pathname === "\/api\/twitch\/bits"/);
  const subscriptions = block(serverSource, 'url.pathname === "/api/twitch/subscriptions"', 'url.pathname === "/api/twitch/bits"');
  assert.match(subscriptions, /twitchAffiliateOnlyRead/);
  assert.doesNotMatch(subscriptions, /throw error/);
});

test("YouTube quota errors stay distinct from Google auth failures", () => {
  assert.match(serverSource, /function isYouTubeQuotaError/);
  assert.match(serverSource, /quotaExceeded/);
  assert.match(serverSource, /dailyLimitExceeded/);
  assert.match(serverSource, /needsReconnect: false/);
  const channel = block(serverSource, 'url.pathname === "/api/youtube/channel"', 'url.pathname === "/api/youtube/analytics"');
  assert.match(channel, /youtubeRouteCall/);
  const quota = block(serverSource, "function youtubeApiErrorResponse(", "async function exchangeMetaCode(");
  assert.match(quota, /isYouTubeQuotaError/);
  assert.match(quota, /needsReconnect: true/);
});

test("X cost guards, URL pricing, since_id reads, and single-flight refresh stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "phase3-x-"));
  const mockLog = path.join(dataDir, "x-mock.ndjson");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.X_OAUTH_MOCK_LOG || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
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
    if (target.hostname !== "api.x.com") {
      await record({ blocked: target.origin, path: target.pathname });
      throw new Error("External HTTP request blocked");
    }
    const method = String(init.method || "GET").toUpperCase();
    await record({ path: target.pathname, method, search: target.search, body: method === "POST" ? String(init.body || "") : "" });
    if (target.pathname === "/2/oauth2/token") {
      return jsonResponse({
        token_type: "bearer",
        expires_in: 7200,
        access_token: "synthetic-x-access-write",
        refresh_token: "synthetic-x-refresh-write",
        scope: "tweet.read tweet.write users.read offline.access"
      });
    }
    if (target.pathname === "/2/users/me") {
      return jsonResponse({ data: { id: "441122334455", name: "Social Cues", username: "socialcues", verified: false } });
    }
    if (target.pathname === "/2/users/441122334455/mentions") {
      return jsonResponse({ data: [{ id: "9001", text: "hello", author_id: "1", conversation_id: "9001", created_at: "2026-12-20T00:00:00.000Z" }], includes: { users: [{ id: "1", name: "Fan", username: "fan" }] } });
    }
    if (target.pathname === "/2/users/441122334455/tweets") {
      return jsonResponse({ data: [{ id: "8001", text: "owned post", author_id: "441122334455", conversation_id: "8001", created_at: "2026-12-20T00:00:00.000Z" }] });
    }
    if (target.pathname === "/2/tweets" && method === "POST") {
      return jsonResponse({ data: { id: "7001", text: "posted" } });
    }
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
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      X_PUBLIC_APP_URL: "https://socialcuesapp.com",
      X_CLIENT_ID: "x-phase3-client-id",
      X_CLIENT_SECRET: "x-phase3-client-secret",
      X_WORKSPACE_DAILY_URL_POST_LIMIT: "1",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      X_OAUTH_MOCK_LOG: mockLog
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const owner = await signup(base, "x");
    const start = await fetch(`${base}/api/oauth/x/start?mode=write`, { redirect: "manual", headers: owner.headers });
    assert.equal(start.status, 302, await start.text());
    const location = new URL(start.headers.get("location"));
    const state = location.searchParams.get("state") || "";
    const callback = await fetch(`${base}/api/oauth/x/callback?code=x-write&state=${encodeURIComponent(state)}`, { headers: owner.headers });
    assert.equal(callback.status, 200, await callback.text());

    const dryRun = await fetch(`${base}/api/x/post`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Read more at https://socialcuesapp.com", live: false })
    });
    const dryRunBody = await dryRun.json();
    assert.equal(dryRun.status, 200, JSON.stringify(dryRunBody));
    assert.equal(dryRunBody.dryRun, true);
    assert.equal(dryRunBody.cost?.containsUrl, true);
    assert.equal(dryRunBody.cost?.estimatedUsd, 0.2);

    const live = await fetch(`${base}/api/x/post`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Read more at https://socialcuesapp.com", live: true })
    });
    const liveBody = await live.json();
    assert.equal(live.status, 200, JSON.stringify(liveBody));
    assert.equal(liveBody.cost?.estimatedUsd, 0.2);
    assert.equal(liveBody.usage?.urlPosts, 1);

    const blocked = await fetch(`${base}/api/x/post`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Another link https://example.com/post", live: true })
    });
    const blockedBody = await blocked.json();
    assert.equal(blocked.status, 429, JSON.stringify(blockedBody));
    assert.match(blockedBody.error || "", /URL-post limit/);

    const modelResponse = await fetch(`${base}/api/model`, { headers: owner.headers });
    const modelBody = await modelResponse.json();
    assert.equal(modelResponse.status, 200, JSON.stringify(modelBody));
    const publicXAccount = (modelBody.connectedAccounts || []).find(account => account.platform === "x");
    assert.ok(publicXAccount, "connected X account missing from workspace model");
    assert.equal(publicXAccount.xUsage, undefined);
    assert.equal(JSON.stringify(modelBody).includes("\"xUsage\""), false);

    const forged = structuredClone(modelBody);
    for (const account of forged.connectedAccounts || []) {
      if (account.platform === "x") {
        account.xUsage = {
          day: new Date().toISOString().slice(0, 10),
          posts: 0,
          urlPosts: 0,
          replies: 0,
          readItems: 0,
          estimatedCostUsd: 0,
          lastMentionsSinceId: "",
          lastTweetsSinceId: ""
        };
      }
    }
    const save = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        operationId: `phase3-xusage-reset-${Date.now()}`,
        kind: "model-save",
        expectedRevision: modelBody.persistence.revision,
        request: forged
      })
    });
    const saveBody = await save.json();
    assert.equal(save.status, 200, JSON.stringify(saveBody));

    const afterSave = await fetch(`${base}/api/model`, { headers: owner.headers });
    const afterSaveBody = await afterSave.json();
    assert.equal(afterSave.status, 200, JSON.stringify(afterSaveBody));
    assert.equal(JSON.stringify(afterSaveBody).includes("\"xUsage\""), false);

    const stillBlocked = await fetch(`${base}/api/x/post`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Bypass attempt https://example.com/reset", live: true })
    });
    const stillBlockedBody = await stillBlocked.json();
    assert.equal(stillBlocked.status, 429, JSON.stringify(stillBlockedBody));
    assert.match(stillBlockedBody.error || "", /URL-post limit/);
    assert.equal(stillBlockedBody.usage?.urlPosts, 1);

    const firstRead = await fetch(`${base}/api/x/engagement`, { headers: owner.headers });
    const firstReadBody = await firstRead.json();
    assert.equal(firstRead.status, 200, JSON.stringify(firstReadBody));
    assert.equal(firstReadBody.ok, true);
    assert.equal(firstReadBody.usage?.lastMentionsSinceId, "9001", JSON.stringify(firstReadBody));
    const secondRead = await fetch(`${base}/api/x/engagement`, { headers: owner.headers });
    const secondReadBody = await secondRead.json();
    assert.equal(secondRead.status, 200, JSON.stringify(secondReadBody));
    assert.equal(secondReadBody.pagination?.mentionsSinceId, "9001");
    assert.equal(secondReadBody.pagination?.tweetsSinceId, "8001");
    const calls = (await readFile(mockLog, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.equal(calls.some(call => call.path === "/2/users/441122334455/mentions" && String(call.search || "").includes("since_id=9001")), true);
    assert.equal(calls.some(call => call.path === "/2/users/441122334455/tweets" && String(call.search || "").includes("since_id=8001")), true);
    assert.equal(calls.some(call => call.blocked), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Patreon stores per-campaign webhook secrets and parses null member identity", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "phase3-patreon-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname !== "www.patreon.com") throw new Error("External HTTP request blocked");
    if (target.pathname === "/api/oauth2/token") {
      return jsonResponse({
        token_type: "Bearer",
        expires_in: 2678400,
        access_token: "synthetic-patreon-access-ok",
        refresh_token: "synthetic-patreon-refresh-ok",
        scope: "identity campaigns campaigns.members campaigns.posts w:campaigns.webhook"
      });
    }
    if (target.pathname === "/api/oauth2/v2/identity") {
      return jsonResponse({
        data: { id: "creator-1", type: "user", attributes: { full_name: "Social Cues", vanity: "socialcues" } },
        included: [{ id: "campaign-1", type: "campaign", attributes: { creation_name: "Social Cues membership", vanity: "socialcues", patron_count: 3 } }]
      });
    }
    if (target.pathname === "/api/oauth2/v2/campaigns") {
      return jsonResponse({ data: [{ id: "campaign-1", type: "campaign", attributes: { creation_name: "Social Cues membership" } }], included: [] });
    }
    if (target.pathname.includes("/members")) {
      return jsonResponse({
        data: [{
          id: "member-1",
          type: "member",
          attributes: { full_name: null, patron_status: "active_patron" },
          relationships: { user: { data: { id: "user-1", type: "user" } } }
        }],
        included: [{ id: "user-1", type: "user", attributes: { full_name: null, image_url: null, vanity: null, url: null } }]
      });
    }
    return jsonResponse({ data: [], included: [] });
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
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      PATREON_PUBLIC_APP_URL: "https://socialcuesapp.com",
      PATREON_CLIENT_ID: "patreon-phase3-client-id",
      PATREON_CLIENT_SECRET: "patreon-phase3-client-secret",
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
    const owner = await signup(base, "patreon");
    const start = await fetch(`${base}/api/oauth/patreon/start`, { redirect: "manual", headers: owner.headers });
    assert.equal(start.status, 302, await start.text());
    const state = new URL(start.headers.get("location")).searchParams.get("state") || "";
    const callback = await fetch(`${base}/api/oauth/patreon/callback?code=patreon-ok&state=${encodeURIComponent(state)}`, { headers: owner.headers });
    assert.equal(callback.status, 200, await callback.text());

    const members = await fetch(`${base}/api/patreon/members`, { headers: owner.headers });
    const membersBody = await members.json();
    assert.equal(members.status, 200, JSON.stringify(membersBody));
    assert.equal(membersBody.members?.[0]?.displayName, "Hidden patron");
    assert.equal(membersBody.members?.[0]?.avatarUrl, "");
    assert.equal(membersBody.members?.[0]?.identityHidden, true);
    assert.equal(membersBody.members?.[0]?.attributes?.full_name, null);

    const secret = "campaign-webhook-secret-1";
    const stored = await fetch(`${base}/api/patreon/webhook/secret`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ secret })
    });
    const storedBody = await stored.json();
    assert.equal(stored.status, 200, JSON.stringify(storedBody));
    assert.equal(storedBody.accountSecretConfigured, true);
    assert.equal(JSON.stringify(storedBody).includes(secret), false);

    const readiness = await fetch(`${base}/api/patreon/webhook/readiness`, { headers: owner.headers });
    const readinessBody = await readiness.json();
    assert.equal(readiness.status, 200, JSON.stringify(readinessBody));
    assert.equal(readinessBody.accountSecretConfigured, true);
    assert.equal(readinessBody.fallbackSecretConfigured, false);
    assert.equal(readinessBody.ready, true);

    const payload = {
      data: {
        id: "member-1",
        type: "member",
        relationships: { campaign: { data: { id: "campaign-1", type: "campaign" } } }
      }
    };
    const raw = JSON.stringify(payload);
    const signature = crypto.createHmac("md5", secret).update(raw).digest("hex");
    const accepted = await fetch(`${base}/api/patreon/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Patreon-Signature": signature,
        "X-Patreon-Event": "members:update"
      },
      body: raw
    });
    const acceptedBody = await accepted.json();
    assert.equal(accepted.status, 200, JSON.stringify(acceptedBody));
    assert.equal(acceptedBody.ok, true);

    const rejected = await fetch(`${base}/api/patreon/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Patreon-Signature": crypto.createHmac("md5", "wrong-secret").update(raw).digest("hex"),
        "X-Patreon-Event": "members:update"
      },
      body: raw
    });
    assert.equal(rejected.status, 401);

    const document = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8").catch(() => "{}"));
    const accounts = walkRecords(document, value => value.platform === "patreon" && value.webhookSecret);
    assert.ok(accounts.length >= 1, "encrypted Patreon webhook secret was not stored");
    assert.equal(JSON.stringify(accounts).includes(secret), false);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Twitch non-Affiliate subscription reads degrade to a non-fatal status", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "phase3-twitch-"));
  const mockLog = path.join(dataDir, "twitch-mock.ndjson");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.TWITCH_OAUTH_MOCK_LOG || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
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
    if (target.hostname !== "id.twitch.tv" && target.hostname !== "api.twitch.tv") {
      await record({ blocked: target.origin });
      throw new Error("External HTTP request blocked");
    }
    await record({ path: target.pathname, search: target.search });
    if (target.pathname === "/oauth2/token") {
      return jsonResponse({
        access_token: "synthetic-tw-access-ok",
        refresh_token: "synthetic-tw-refresh-ok",
        expires_in: 14400,
        scope: ["user:read:email", "channel:read:subscriptions", "moderator:read:followers", "clips:edit"],
        token_type: "bearer"
      });
    }
    if (target.pathname === "/oauth2/validate") {
      return jsonResponse({
        client_id: "tw-phase3-client-id",
        login: "social_cues",
        scopes: ["user:read:email", "channel:read:subscriptions", "moderator:read:followers", "clips:edit"],
        user_id: "123456789",
        expires_in: 14400
      });
    }
    if (target.pathname === "/helix/users") {
      return jsonResponse({ data: [{ id: "123456789", login: "social_cues", display_name: "Social Cues", broadcaster_type: "" }] });
    }
    if (target.pathname === "/helix/subscriptions" || target.pathname === "/helix/bits/leaderboard") {
      await record({ affiliateCall: target.pathname });
      return jsonResponse({ error: "Bad Request", status: 400, message: "broadcaster is not a partner or affiliate" }, 400);
    }
    return jsonResponse({ error: "Not Found", status: 404, message: "unexpected Twitch path" }, 404);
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
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      TWITCH_PUBLIC_APP_URL: "https://socialcuesapp.com",
      TWITCH_CLIENT_ID: "tw-phase3-client-id",
      TWITCH_CLIENT_SECRET: "tw-phase3-client-secret",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      TWITCH_OAUTH_MOCK_LOG: mockLog
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const owner = await signup(base, "twitch");
    const start = await fetch(`${base}/api/oauth/twitch/start`, { redirect: "manual", headers: owner.headers });
    assert.equal(start.status, 302, await start.text());
    const state = new URL(start.headers.get("location")).searchParams.get("state") || "";
    const callback = await fetch(`${base}/api/oauth/twitch/callback?code=tw-ok&state=${encodeURIComponent(state)}`, { headers: owner.headers });
    assert.equal(callback.status, 200, await callback.text());

    const subscriptions = await fetch(`${base}/api/twitch/subscriptions`, { headers: owner.headers });
    const subscriptionsBody = await subscriptions.json();
    assert.equal(subscriptions.status, 200, JSON.stringify(subscriptionsBody));
    assert.equal(subscriptionsBody.ok, true);
    assert.equal(subscriptionsBody.available, false);
    assert.equal(subscriptionsBody.status, "not-affiliate");
    assert.equal(subscriptionsBody.message, "Channel is not a Twitch Affiliate/Partner");

    const bits = await fetch(`${base}/api/twitch/bits`, { headers: owner.headers });
    const bitsBody = await bits.json();
    assert.equal(bits.status, 200, JSON.stringify(bitsBody));
    assert.equal(bitsBody.available, false);
    assert.equal(bitsBody.status, "needs-scope");

    const calls = (await readFile(mockLog, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.equal(calls.some(call => call.affiliateCall), false, "non-affiliate channels should not call Affiliate-only Helix endpoints");
    assert.equal(calls.some(call => call.blocked), false);
    assert.equal(child.exitCode, null, output.text);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("YouTube 403 quotaExceeded does not mark a valid Google token for reconnect", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "phase3-youtube-"));
  const mockMode = path.join(dataDir, "google-mock-mode.txt");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(mockMode, "ok\n");
  await writeFile(guardPath, `
import { readFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const modePath = process.env.GOOGLE_OAUTH_MOCK_MODE || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname === "oauth2.googleapis.com" && target.pathname === "/token") {
      return jsonResponse({
        token_type: "Bearer",
        expires_in: 3600,
        access_token: "synthetic-yt-access-ok",
        refresh_token: "synthetic-yt-refresh-ok",
        scope: "https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl https://www.googleapis.com/auth/yt-analytics.readonly"
      });
    }
    if (target.hostname === "www.googleapis.com" && target.pathname === "/youtube/v3/channels") {
      const mode = (await readFile(modePath, "utf8").catch(() => "ok")).trim();
      if (mode === "quota") {
        return jsonResponse({
          error: {
            code: 403,
            message: "The request cannot be completed because you have exceeded your quota.",
            errors: [{ message: "quota exceeded", domain: "youtube.quota", reason: "quotaExceeded" }],
            status: "PERMISSION_DENIED"
          }
        }, 403);
      }
      if (mode === "daily") {
        return jsonResponse({
          error: {
            code: 403,
            message: "Daily Limit Exceeded",
            errors: [{ message: "daily limit", domain: "usageLimits", reason: "dailyLimitExceeded" }]
          }
        }, 403);
      }
      if (mode === "auth") {
        return jsonResponse({
          error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }], status: "UNAUTHENTICATED" }
        }, 401);
      }
      return jsonResponse({
        items: [{ id: "UCcontractyoutube01", snippet: { title: "Contract YouTube Channel", customUrl: "@contract-youtube" } }]
      });
    }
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
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      GOOGLE_PUBLIC_APP_URL: "https://socialcuesapp.com",
      GOOGLE_CLIENT_ID: "yt-phase3-client.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "yt-phase3-client-secret",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      GOOGLE_OAUTH_MOCK_MODE: mockMode
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  try {
    await waitForServer(base, child, () => output.text);
    const owner = await signup(base, "youtube");
    const start = await fetch(`${base}/api/oauth/youtube/start`, { redirect: "manual", headers: owner.headers });
    assert.equal(start.status, 302, await start.text());
    const state = new URL(start.headers.get("location")).searchParams.get("state") || "";
    const callback = await fetch(`${base}/api/oauth/youtube/callback?code=yt-ok&state=${encodeURIComponent(state)}`, { headers: owner.headers });
    assert.equal(callback.status, 200, await callback.text());

    await writeFile(mockMode, "quota\n");
    const quota = await fetch(`${base}/api/youtube/channel`, { headers: owner.headers });
    const quotaBody = await quota.json();
    assert.equal(quota.status, 429, JSON.stringify(quotaBody));
    assert.equal(quotaBody.quotaExceeded, true);
    assert.equal(quotaBody.status, "quota-exceeded");
    assert.equal(quotaBody.needsReconnect, false);
    assert.match(quotaBody.error || "", /quota is exhausted/i);

    const accountAfterQuota = await fetch(`${base}/api/youtube/account`, { headers: owner.headers });
    const accountAfterQuotaBody = await accountAfterQuota.json();
    assert.equal(accountAfterQuota.status, 200, JSON.stringify(accountAfterQuotaBody));
    assert.equal(accountAfterQuotaBody.account?.needsReconnect, undefined);
    assert.equal(accountAfterQuotaBody.account?.connected, true);

    await writeFile(mockMode, "daily\n");
    const daily = await fetch(`${base}/api/youtube/channel`, { headers: owner.headers });
    const dailyBody = await daily.json();
    assert.equal(daily.status, 429, JSON.stringify(dailyBody));
    assert.equal(dailyBody.quotaExceeded, true);
    assert.equal(dailyBody.needsReconnect, false);

    await writeFile(mockMode, "auth\n");
    const auth = await fetch(`${base}/api/youtube/channel`, { headers: owner.headers });
    const authBody = await auth.json();
    assert.equal(auth.status, 401, JSON.stringify(authBody));
    assert.equal(authBody.needsReconnect, true);
    assert.equal(authBody.quotaExceeded, undefined);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
