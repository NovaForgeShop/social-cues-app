// Instagram Login /me shape compatibility checks.
// Run from the repository root: node --test instagram-me-profile.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  instagramMeAppScopedId,
  instagramMeUserId,
  instagramMeUsername,
  unwrapInstagramMePayload
} from "./instagram-me-profile.mjs";

const CANONICAL_INSTAGRAM_CALLBACK = "https://socialcuesapp.com/api/oauth/instagram/callback";
const ENCRYPTION_KEY = "instagram-me-profile-encryption-key";
const SESSION_SECRET = "instagram-me-profile-session-secret";
const PROFILE_ID = "17841400000000001";
const APP_SCOPED_ID = "17840000000000099";
const LONG_TOKEN = "synthetic-ig-me-long-ok";

test("unwrapInstagramMePayload reads flat and data[0] Instagram /me shapes", () => {
  const flat = unwrapInstagramMePayload({ user_id: PROFILE_ID, username: "socialcues", id: APP_SCOPED_ID });
  assert.equal(flat.user_id, PROFILE_ID);
  assert.equal(flat.username, "socialcues");
  assert.equal(flat.id, APP_SCOPED_ID);
  const wrapped = unwrapInstagramMePayload({
    data: [{ user_id: PROFILE_ID, username: "wrappedcues", id: APP_SCOPED_ID }]
  });
  assert.equal(instagramMeUserId({ data: [{ user_id: PROFILE_ID, username: "wrappedcues" }] }), PROFILE_ID);
  assert.equal(instagramMeUsername(wrapped), "wrappedcues");
  assert.equal(instagramMeAppScopedId(wrapped), APP_SCOPED_ID);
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

test("Instagram Login connect stores professional user_id from a data-wrapped /me payload", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "instagram-me-connect-"));
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const profileId = "${PROFILE_ID}";
const appScopedId = "${APP_SCOPED_ID}";
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (["http:", "https:"].includes(target.protocol) && !loopback.has(target.hostname)) {
    if (target.hostname === "api.instagram.com" && target.pathname === "/oauth/access_token") {
      return jsonResponse({ access_token: "synthetic-ig-short-ok", user_id: profileId, permissions: "instagram_business_basic" });
    }
    if (target.hostname === "graph.instagram.com" && target.pathname === "/access_token") {
      return jsonResponse({ access_token: "${LONG_TOKEN}", token_type: "bearer", expires_in: 5184000 });
    }
    if (target.hostname === "graph.instagram.com" && target.pathname.endsWith("/me")) {
      return jsonResponse({ data: [{ id: appScopedId, user_id: profileId, username: "wrappedcues", account_type: "BUSINESS", media_count: 2 }] });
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
      INSTAGRAM_APP_ID: "ig-me-profile-app-id",
      INSTAGRAM_APP_SECRET: "ig-me-profile-app-secret",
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
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Instagram Me Owner",
        email: `barton.cory.m+ig-me-${Date.now()}@gmail.com`,
        password: "ig-me-profile-password-2026",
        workspaceName: "Instagram Me Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody) + output.text);
    const authHeaders = { Authorization: `Bearer ${signupBody.session.token}` };
    const start = await fetch(`${base}/api/oauth/instagram/start`, { redirect: "manual", headers: authHeaders });
    assert.equal(start.status, 302, await start.text());
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const callback = await fetch(`${base}/api/oauth/instagram/callback?code=ig-ok&state=${encodeURIComponent(state)}`, { headers: authHeaders });
    const callbackText = await callback.text();
    assert.equal(callback.status, 200, callbackText.slice(0, 400) + output.text);
    assert.match(callbackText, /Instagram connected/);
    const model = await (await fetch(`${base}/api/model`, { headers: authHeaders })).json();
    const account = (model.connectedAccounts || []).find(item => item.platform === "instagram" && item.oauthProvider === "instagram");
    assert.ok(account, JSON.stringify(model.connectedAccounts));
    assert.equal(account.providerAccountId, APP_SCOPED_ID);
    assert.equal(account.instagramUserId, PROFILE_ID);
    assert.equal(account.handle, "@wrappedcues");
    assert.equal(JSON.stringify(model).includes(LONG_TOKEN), false);
    assert.equal(CANONICAL_INSTAGRAM_CALLBACK.includes("/api/oauth/instagram/callback"), true);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
