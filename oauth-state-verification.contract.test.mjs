// Shared OAuth state checks and the Meta callback address.
// Runs the real state helpers and a local Social Cues server only.
// Does not call Meta, OpenAI, Stripe, Supabase, or any other outside service.
// Run from the repository root: node --test oauth-state-verification.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const serverSource = await readFile(new URL("./server.mjs", import.meta.url), "utf8");
const REPLAY_ERROR = "OAuth state was already used. Start the connection again.";
const OWNER_REQUIRED_ERROR = "Sign in to the same Social Cues account that started this connection, then try again.";
const OWNER_MISMATCH_ERROR = "OAuth state belongs to a different signed-in Social Cues user. Start the connection again from the app.";
const CANONICAL_META_CALLBACK = "https://socialcuesapp.com/api/oauth/meta/callback";
const CALLBACK_PROVIDERS = ["Threads", "X", "TikTok", "Pinterest", "Etsy", "Shopify", "Twitch", "Canva", "YouTube", "Instagram", "Meta", "LinkedIn", "Patreon", "Discord"];

function block(source, start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.ok(startAt >= 0 && endAt > startAt, `source block not found: ${start}`);
  return source.slice(startAt, endAt);
}

const sandbox = {
  crypto,
  Buffer,
  Date,
  runtimeMode: "local",
  seq: 0,
  uid(prefix) {
    sandbox.seq += 1;
    return `${prefix}-${sandbox.seq}`;
  },
  signedOAuthStatePayload(payload = {}) {
    return crypto.createHmac("sha256", "oauth-state-test-secret").update(JSON.stringify(payload)).digest("base64url");
  },
  decodeOAuthState(state = "") {
    try {
      const parsed = JSON.parse(Buffer.from(String(state), "base64url").toString("utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  },
  timingSafeEqualText(left, right) {
    const a = Buffer.from(String(left));
    const b = Buffer.from(String(right));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  },
  recordOAuthEvent() {
    return null;
  }
};
vm.createContext(sandbox);
vm.runInContext(block(serverSource, "const oauthPendingStateCap = 200;", "async function oauthStartSession("), sandbox);
vm.runInContext(block(serverSource, "function escapeHtml(value)", "const pricingPresentationSchemaVersion"), sandbox);

function session(id) {
  return id ? { user: { id } } : null;
}

function freshModel() {
  return { oauthStates: [], oauthConsumedStates: [] };
}

function dropPending(model) {
  model.oauthStates = [];
}

test("vercel mode rejects a stored OAuth state when logged out or signed in as someone else", () => {
  sandbox.runtimeMode = "vercel";
  const loggedOutModel = freshModel();
  const loggedOutState = sandbox.createOAuthState(loggedOutModel, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  const loggedOut = sandbox.consumeOAuthState(loggedOutModel, "meta", loggedOutState, { session: null });
  assert.equal(loggedOut.ok, false);
  assert.equal(loggedOut.error, OWNER_REQUIRED_ERROR);
  assert.deepEqual(loggedOutModel.oauthConsumedStates, []);

  const mismatchModel = freshModel();
  const mismatchState = sandbox.createOAuthState(mismatchModel, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  const mismatch = sandbox.consumeOAuthState(mismatchModel, "meta", mismatchState, { session: session("user-b") });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, OWNER_MISMATCH_ERROR);

  const missingOwnerModel = freshModel();
  const missingOwnerState = sandbox.createOAuthState(missingOwnerModel, "meta", "facebook", {});
  const missingOwner = sandbox.consumeOAuthState(missingOwnerModel, "meta", missingOwnerState, { session: session("user-a") });
  assert.equal(missingOwner.ok, false);
  assert.equal(missingOwner.error, OWNER_REQUIRED_ERROR);

  const acceptedModel = freshModel();
  const acceptedState = sandbox.createOAuthState(acceptedModel, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  const accepted = sandbox.consumeOAuthState(acceptedModel, "meta", acceptedState, { session: session("user-a") });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.record.ownerUserId, "user-a");
  assert.equal(acceptedModel.oauthConsumedStates.some(entry => entry.provider === "meta" && entry.state === acceptedState), true);
});

test("vercel mode rejects signed-recovery OAuth state when logged out, missing an owner, or mismatched", () => {
  sandbox.runtimeMode = "vercel";

  const loggedOutModel = freshModel();
  const loggedOutState = sandbox.createOAuthState(loggedOutModel, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  dropPending(loggedOutModel);
  const loggedOut = sandbox.consumeOAuthState(loggedOutModel, "meta", loggedOutState, { session: null });
  assert.equal(loggedOut.ok, false);
  assert.equal(loggedOut.error, OWNER_REQUIRED_ERROR);
  assert.equal(loggedOut.recoveredFromSignedState, undefined);

  const missingOwnerModel = freshModel();
  const missingOwnerState = sandbox.createOAuthState(missingOwnerModel, "youtube", "youtube", {});
  dropPending(missingOwnerModel);
  const missingOwner = sandbox.consumeOAuthState(missingOwnerModel, "youtube", missingOwnerState, { session: session("user-a") });
  assert.equal(missingOwner.ok, false);
  assert.equal(missingOwner.error, OWNER_REQUIRED_ERROR);

  const userIdOnlyModel = freshModel();
  const userIdOnlyState = sandbox.createOAuthState(userIdOnlyModel, "youtube", "youtube", { userId: "user-a" });
  dropPending(userIdOnlyModel);
  const userIdOnly = sandbox.consumeOAuthState(userIdOnlyModel, "youtube", userIdOnlyState, { session: null });
  assert.equal(userIdOnly.ok, false);
  assert.equal(userIdOnly.error, OWNER_REQUIRED_ERROR);

  const mismatchModel = freshModel();
  const mismatchState = sandbox.createOAuthState(mismatchModel, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  dropPending(mismatchModel);
  const mismatch = sandbox.consumeOAuthState(mismatchModel, "meta", mismatchState, { session: session("user-b") });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, OWNER_MISMATCH_ERROR);

  const direct = sandbox.validateSignedOAuthState("meta", mismatchState, { session: null });
  assert.equal(direct.ok, false);
  assert.equal(direct.error, OWNER_REQUIRED_ERROR);
});

test("an accepted OAuth state cannot be replayed from the pending list or from its signature", () => {
  sandbox.runtimeMode = "vercel";
  const storedModel = freshModel();
  const storedState = sandbox.createOAuthState(storedModel, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  const stored = sandbox.consumeOAuthState(storedModel, "meta", storedState, { session: session("user-a") });
  assert.equal(stored.ok, true);
  storedModel.oauthStates.push({
    state: storedState,
    provider: "meta",
    platform: "facebook",
    ownerUserId: "user-a",
    userId: "user-a",
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  });
  const storedReplay = sandbox.consumeOAuthState(storedModel, "meta", storedState, { session: session("user-a") });
  assert.equal(storedReplay.ok, false);
  assert.equal(storedReplay.error, REPLAY_ERROR);

  const signedModel = freshModel();
  const signedState = sandbox.createOAuthState(signedModel, "youtube", "youtube", { ownerUserId: "user-a", userId: "user-a" });
  dropPending(signedModel);
  const signed = sandbox.consumeOAuthState(signedModel, "youtube", signedState, { session: session("user-a") });
  assert.equal(signed.ok, true);
  assert.equal(signed.recoveredFromSignedState, true);
  const signedReplay = sandbox.consumeOAuthState(signedModel, "youtube", signedState, { session: session("user-a") });
  assert.equal(signedReplay.ok, false);
  assert.equal(signedReplay.error, REPLAY_ERROR);
  assert.equal(signedModel.oauthConsumedStates.filter(entry => entry.state === signedState).length, 1);
});

test("pending OAuth states drop expired rows before keeping the newest 200", () => {
  sandbox.runtimeMode = "local";
  const model = freshModel();
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  for (let index = 0; index < 30; index += 1) {
    model.oauthStates.push({ state: `expired-${index}`, provider: "meta", expiresAt: expiredAt });
  }
  const first = sandbox.createOAuthState(model, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  assert.equal(model.oauthStates.some(entry => String(entry.state).startsWith("expired-")), false);
  for (let index = 0; index < 200; index += 1) {
    sandbox.createOAuthState(model, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  }
  assert.equal(model.oauthStates.length, 200);
  assert.equal(model.oauthStates.some(entry => entry.state === first), false);
  assert.equal(serverSource.includes(".slice(-20)"), false);
  assert.equal(serverSource.includes("slice(-oauthPendingStateCap);\n  model.oauthStates.push"), false);
  assert.match(serverSource, /model\.oauthStates = model\.oauthStates\.slice\(-oauthPendingStateCap\)/);
});

test("local mode still accepts a stored state without the hosted owner rule unless that rule is requested", () => {
  sandbox.runtimeMode = "local";
  const openModel = freshModel();
  const openState = sandbox.createOAuthState(openModel, "youtube", "youtube", { ownerUserId: "user-a", userId: "user-a" });
  const open = sandbox.consumeOAuthState(openModel, "youtube", openState, { session: null });
  assert.equal(open.ok, true);

  const requiredModel = freshModel();
  const requiredState = sandbox.createOAuthState(requiredModel, "meta", "facebook", { ownerUserId: "user-a", userId: "user-a" });
  const required = sandbox.consumeOAuthState(requiredModel, "meta", requiredState, { session: null, requireSessionOwner: true });
  assert.equal(required.ok, false);
  assert.equal(required.error, OWNER_REQUIRED_ERROR);
});

test("callback error pages escape the OAuth state error", () => {
  const hostile = `"><img src=x onerror=alert(1)>`;
  const escaped = sandbox.escapeHtml(hostile);
  assert.equal(escaped.includes("<"), false);
  assert.equal(escaped.includes(">"), false);
  assert.match(escaped, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(serverSource.includes("<p>${stateCheck.error}</p>"), false);
  for (const name of CALLBACK_PROVIDERS) {
    assert.ok(
      serverSource.includes(`oauthStateRejectedBody("${name}"`),
      `${name} callback must use the friendly state-rejected return`
    );
  }
  assert.equal(serverSource.includes("${escapeHtml(stateCheck.error)}"), false);
});

test("Meta redirect URI is the configured site URL, not the request host", () => {
  const redirect = block(serverSource, "function metaRedirectUri(", "function instagramRedirectUri(");
  assert.match(redirect, /configuredPublicBaseUrl\(metaPublicAppUrl\)/);
  assert.doesNotMatch(redirect, /headers|x-forwarded-host|requestPublicBaseUrl/);
  assert.match(serverSource, /stateCheck\.record\.redirectUri \|\| metaRedirectUri\(\)/);
  const pages = block(serverSource, "async function syncMetaAssetsFromToken(", "async function inspectInstagramPageLinks(");
  assert.match(pages, /Array\.isArray\(pages\.data\)/);
  assert.match(pages, /if \(!page \|\| typeof page !== "object" \|\| !page\.id\) continue;/);
  assert.match(serverSource, /No pages returned by current permissions/);
  assert.match(serverSource, /No linked Instagram business account returned/);
  assert.equal(serverSource.includes("stateCheck.record.platform || platform"), false);
});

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
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "SOCIAL_CUES_DATA_DIR", "SOCIAL_CUES_TEST_EXTERNAL_REQUEST_LOG"].includes(name)) {
      delete env[name];
    }
  }
  return { ...env, ...overrides };
}

test("Meta start and callback keep the canonical redirect and escape state errors", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "oauth-state-meta-"));
  const requestLog = path.join(dataDir, "external-http-requests.ndjson");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.SOCIAL_CUES_TEST_EXTERNAL_REQUEST_LOG || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (logPath) await appendFile(logPath, JSON.stringify({ origin: target.origin }) + "\\n");
    throw new Error("External HTTP request blocked");
  }
  return originalFetch(input, init);
};
`);
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: hermeticEnv({
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SENTRY_DSN: "",
      PUBLIC_APP_URL: "https://socialcuesapp.com",
      META_PUBLIC_APP_URL: "https://socialcuesapp.com",
      META_APP_ID: "oauth-state-meta-app-id",
      META_APP_SECRET: "oauth-state-meta-app-secret",
      AUTH_SESSION_SECRET: "oauth-state-meta-session-secret",
      OAUTH_TOKEN_ENCRYPTION_KEY: "oauth-state-meta-encryption-key",
      SOCIAL_CUES_DATA_DIR: dataDir,
      SOCIAL_CUES_TEST_EXTERNAL_REQUEST_LOG: requestLog
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const hostileHeaders = {
    "x-forwarded-host": "attacker.example",
    "x-forwarded-proto": "http"
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 160 && !ready; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`server exited before startup\n${output}`);
      try {
        const health = await fetch(`${base}/health`);
        ready = health.ok;
      } catch {
        ready = false;
      }
      if (!ready) await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!ready) throw new Error(`server did not start\n${output}`);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "OAuth State Owner",
        email: `barton.cory.m+oauth-state-${Date.now()}@gmail.com`,
        password: "oauth-state-password-2026",
        workspaceName: "OAuth State Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200);
    const token = signupBody.session?.token || "";
    assert.ok(token);

    const start = await fetch(`${base}/api/oauth/meta/start?platform=facebook`, {
      redirect: "manual",
      headers: { ...hostileHeaders, Authorization: `Bearer ${token}` }
    });
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location"));
    assert.equal(location.hostname, "www.facebook.com");
    assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_META_CALLBACK);
    assert.equal(location.href.includes("attacker.example"), false);
    const state = location.searchParams.get("state");
    assert.ok(state);

    const status = await fetch(`${base}/api/oauth/meta/status`, { headers: hostileHeaders });
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.redirectUri, CANONICAL_META_CALLBACK);
    assert.deepEqual(statusBody.validOAuthRedirectUris, [CANONICAL_META_CALLBACK]);
    assert.equal(statusBody.blockedRedirectFix?.exactValue, CANONICAL_META_CALLBACK);

    const saved = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
    const record = (saved.shared?.oauthStates || []).find(entry => entry.state === state);
    assert.equal(record?.redirectUri, CANONICAL_META_CALLBACK);

    const hostileState = `"><img src=x onerror=alert(1)>`;
    const callback = await fetch(`${base}/api/oauth/meta/callback?code=oauth-state-local-code&state=${encodeURIComponent(hostileState)}`, {
      headers: hostileHeaders
    });
    const callbackText = await callback.text();
    assert.equal(callback.status, 400);
    assert.match(callbackText, /Facebook wasn(?:'|&#39;)t connected/);
    assert.match(callbackText, /already used/);
    assert.doesNotMatch(callbackText, /state rejected/i);
    assert.equal(callbackText.includes("<img"), false);
    assert.equal(callbackText.includes("onerror"), false);
    assert.equal(callbackText.includes("attacker.example"), false);

    let external = "";
    try {
      external = await readFile(requestLog, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    assert.equal(external, "");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(resolve => child.once("close", resolve));
      if (child.connected) child.send({ type: "social-cues-local-shutdown" });
      else child.kill();
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 4000))]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2000))]);
      }
    }
    await rm(dataDir, { recursive: true, force: true });
  }
});
