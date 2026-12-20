// OpusClip OAuth security checks. Runs the real Social Cues server with a fake OpusClip MCP OAuth API.
// Does not call OpusClip or any other outside service.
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
const CANONICAL_CALLBACK = "https://opusclip-dashboard.example.test/api/oauth/opusclip/callback";
const ENCRYPTION_KEY = "opusclip-oauth-test-encryption-key";
const SESSION_SECRET = "opusclip-oauth-test-session-secret";
const ACCESS_TOKEN = "synthetic-opusclip-access-ok";
const REFRESH_TOKEN = "synthetic-opusclip-refresh-ok";
const REFRESHED_TOKEN = "synthetic-opusclip-access-rotated";
const ROTATED_REFRESH = "synthetic-opusclip-refresh-rotated";
const ACCOUNT_ID = "opusclip-org-1001";
const HOUR_SECONDS = 3600;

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
    if (/^(?:META|FACEBOOK|INSTAGRAM|THREADS|X_|TWITTER|TIKTOK|PINTEREST|CANVA|SHOPIFY|ETSY|LINKEDIN|PATREON|TWITCH|GOOGLE|YOUTUBE|DISCORD|HEYGEN|OPUSCLIP|MANYCHAT|ELEVENLABS|REDDIT|OPENAI|STRIPE|SUPABASE|SENTRY|VERCEL|VAPID|RESEND|VIZARD)_/i.test(name)
      || ["VERCEL", "AUTH_SESSION_SECRET", "OAUTH_TOKEN_ENCRYPTION_KEY", "PUBLIC_APP_URL", "APP_URL", "BRAND_HOME_URL", "BRAND_DOMAIN", "SOCIAL_CUES_DATA_DIR", "OPUSCLIP_OAUTH_MOCK_LOG"].includes(name)) {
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

test("OpusClip redirect URI is canonical and OAuth state stays on the shared registry", () => {
  assert.match(serverSource, /function opusclipRedirectUri\(\)/);
  assert.match(serverSource, /configuredPublicBaseUrl\(opusclipPublicAppUrl\)/);
  assert.match(serverSource, /\/api\/oauth\/opusclip\/callback/);
  assert.match(serverSource, /sharedRegistryKeys = \[[^\]]*opusclipOAuthStates/);
  assert.match(serverSource, /delete safe\.opusclipOAuthStates/);
  assert.match(serverSource, /provider === "opusclip"/);
  assert.doesNotMatch(serverSource, /VIZARDAI_API_KEY/);
});

test("OpusClip callback, DCR, PKCE, refresh, and legacy Vizard state stay on the fake provider", async () => {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(path.join(tmpdir(), "opusclip-oauth-"));
  const mockLog = path.join(dataDir, "opusclip-mock.ndjson");
  const guardPath = path.join(dataDir, "external-request-guard.mjs");
  await writeFile(guardPath, `
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.OPUSCLIP_OAUTH_MOCK_LOG || "";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const accountId = ${JSON.stringify(ACCOUNT_ID)};

async function record(entry) {
  if (logPath) await appendFile(logPath, JSON.stringify(entry) + "\\n");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (!["http:", "https:"].includes(target.protocol) || loopback.has(target.hostname)) return originalFetch(input, init);
  const allowed = target.hostname === "mcp.opus.pro" || target.hostname.endsWith(".authkit.app");
  if (!allowed) throw new Error("External HTTP request blocked: " + target.hostname);
  const bodyText = String(init.body || "");
  const params = bodyText && !bodyText.startsWith("{") ? new URLSearchParams(bodyText) : null;
  await record({
    method: init.method || "GET",
    path: target.pathname,
    host: target.hostname,
    grantType: params?.get("grant_type") || "",
    redirectUri: params?.get("redirect_uri") || "",
    code: params?.get("code") || "",
    codeVerifier: params?.get("code_verifier") || "",
    clientId: params?.get("client_id") || "",
    protocol: init.headers?.["MCP-Protocol-Version"] || init.headers?.["mcp-protocol-version"] || "",
    session: init.headers?.["Mcp-Session-Id"] || init.headers?.["mcp-session-id"] || ""
  });
  if (target.pathname.includes("oauth-protected-resource")) {
    return jsonResponse({
      resource: "https://mcp.opus.pro/mcp",
      authorization_servers: ["https://focused-horizon-38.authkit.app"]
    });
  }
  if (target.pathname.includes("oauth-authorization-server")) {
    return jsonResponse({
      issuer: "https://focused-horizon-38.authkit.app",
      authorization_endpoint: "https://focused-horizon-38.authkit.app/oauth2/authorize",
      token_endpoint: "https://focused-horizon-38.authkit.app/oauth2/token",
      registration_endpoint: "https://focused-horizon-38.authkit.app/oauth2/register",
      revocation_endpoint: "https://focused-horizon-38.authkit.app/oauth2/revoke",
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["openid", "profile", "email", "offline_access"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"]
    });
  }
  if (target.pathname === "/oauth2/register") {
    return jsonResponse({ client_id: "dcr-opusclip-client", token_endpoint_auth_method: "none" }, 201);
  }
  if (target.pathname === "/oauth2/token") {
    const grant = params?.get("grant_type") || "";
    if (grant === "refresh_token") {
      return jsonResponse({ access_token: ${JSON.stringify(REFRESHED_TOKEN)}, refresh_token: ${JSON.stringify(ROTATED_REFRESH)}, expires_in: ${HOUR_SECONDS}, token_type: "Bearer", scope: "openid offline_access" });
    }
    return jsonResponse({ access_token: ${JSON.stringify(ACCESS_TOKEN)}, refresh_token: ${JSON.stringify(REFRESH_TOKEN)}, expires_in: ${HOUR_SECONDS}, token_type: "Bearer", scope: "openid offline_access" });
  }
  if (target.pathname === "/oauth2/revoke") return new Response(null, { status: 204 });
  if (target.pathname === "/mcp") {
    const message = bodyText ? JSON.parse(bodyText) : {};
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (message.method === "initialize") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "opusclip-session-1" }
      });
    }
    if (message.method === "tools/list") {
      return jsonResponse({ jsonrpc: "2.0", id: message.id, result: { tools: [
        { name: "opusclip_whoami", inputSchema: { type: "object", properties: {} } },
        { name: "opusclip_submit_project", inputSchema: { type: "object", properties: { video_url: { type: "string" } }, required: ["video_url"] } },
        { name: "opusclip_list_clips", inputSchema: { type: "object", properties: { project_id: { type: "string" } }, required: ["project_id"] } }
      ] } });
    }
    if (message.method === "tools/call" && message.params?.name === "opusclip_whoami") {
      return jsonResponse({ jsonrpc: "2.0", id: message.id, result: { structuredContent: { org: { id: accountId, name: "Social Cues", plan: "Pro Beta" } } } });
    }
    if (message.method === "tools/call") {
      return jsonResponse({ jsonrpc: "2.0", id: message.id, result: { structuredContent: { status: "processing", project_id: "project-opusclip-1" } } });
    }
    return jsonResponse({ jsonrpc: "2.0", id: message.id, error: { message: "unexpected" } }, 400);
  }
  throw new Error("Unexpected OpusClip URL " + target.href);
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
      OPUSCLIP_PUBLIC_APP_URL: "https://opusclip-dashboard.example.test",
      OPUSCLIP_MCP_URL: "https://mcp.opus.pro/mcp",
      AUTH_SESSION_SECRET: SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SOCIAL_CUES_DATA_DIR: dataDir,
      OPUSCLIP_OAUTH_MOCK_LOG: mockLog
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
    const anonymous = await fetch(`${base}/api/oauth/opusclip/start`, { redirect: "manual", headers: hostileHeaders });
    assert.equal(anonymous.status, 401);
    assert.equal((await readFile(mockLog, "utf8").catch(() => "")).trim(), "");

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...hostileHeaders },
      body: JSON.stringify({
        name: "OpusClip Owner",
        email: `barton.cory.m+opusclip-oauth-${Date.now()}@gmail.com`,
        password: "opusclip-oauth-password-2026",
        workspaceName: "OpusClip Workspace"
      })
    });
    const signupBody = await signup.json();
    assert.equal(signup.status, 200, JSON.stringify(signupBody));
    const ownerId = signupBody.user?.id || signupBody.session?.user?.id;
    const authHeaders = { ...hostileHeaders, Authorization: `Bearer ${signupBody.session.token}` };

    const start = await fetch(`${base}/api/oauth/opusclip/start`, { redirect: "manual", headers: authHeaders });
    const startText = await start.text();
    assert.equal(start.status, 302, startText);
    const location = new URL(start.headers.get("location"));
    assert.equal(location.origin, "https://focused-horizon-38.authkit.app");
    assert.equal(location.searchParams.get("redirect_uri"), CANONICAL_CALLBACK);
    assert.equal(location.searchParams.get("client_id"), "dcr-opusclip-client");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.equal(location.searchParams.get("resource"), "https://mcp.opus.pro/mcp");
    assert.equal(location.href.includes("attacker.example"), false);
    const state = location.searchParams.get("state") || "";
    assert.match(state, /^state-/);

    const document = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
    const record = walkRecords(document, value => value.provider === "opusclip" && value.state === state && value.codeVerifier)[0];
    assert.equal(record?.ownerUserId, ownerId);
    assert.equal(location.searchParams.get("code_challenge"), crypto.createHash("sha256").update(record.codeVerifier).digest("base64url"));

    const callback = await fetch(`${base}/api/oauth/opusclip/callback?code=opusclip-ok&state=${encodeURIComponent(state)}`, { headers: authHeaders });
    const callbackText = await callback.text();
    assert.equal(callback.status, 200, callbackText.slice(0, 400));
    assert.match(callbackText, /OpusClip connected/);
    assert.equal(callbackText.includes(ACCESS_TOKEN), false);

    const storedDocument = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
    const stored = walkRecords(storedDocument, value => value.platform === "opusclip" && value.oauthProvider === "opusclip" && value.providerAccountId === ACCOUNT_ID).at(-1);
    assert.equal(stored.status, "connected");
    assert.equal(decryptCredential(stored.credential), ACCESS_TOKEN);
    assert.equal(decryptCredential(stored.refreshCredential), REFRESH_TOKEN);
    assert.equal(JSON.stringify(storedDocument).includes(ACCESS_TOKEN), false);

    const replay = await fetch(`${base}/api/oauth/opusclip/callback?code=opusclip-ok&state=${encodeURIComponent(state)}`, { headers: authHeaders });
    assert.equal(replay.status, 400);
    assert.match(await replay.text(), /already used/);

    stored.tokenExpiresAt = new Date(Date.now() + 90 * 1000).toISOString();
    await writeFile(path.join(dataDir, "model.json"), JSON.stringify(storedDocument));
    const refreshCalls = await Promise.all([
      fetch(`${base}/api/oauth/opusclip/status`, { headers: authHeaders }),
      fetch(`${base}/api/oauth/opusclip/status`, { headers: authHeaders })
    ]);
    assert.equal(refreshCalls.every(response => response.status === 200), true);
    const afterRefresh = JSON.parse(await readFile(path.join(dataDir, "model.json"), "utf8"));
    const refreshed = walkRecords(afterRefresh, value => value.platform === "opusclip" && value.providerAccountId === ACCOUNT_ID).at(-1);
    assert.equal(decryptCredential(refreshed.credential), REFRESHED_TOKEN);
    const mockCalls = (await readFile(mockLog, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.equal(mockCalls.filter(call => call.grantType === "refresh_token").length, 1);
    assert.equal(mockCalls.some(call => call.path === "/oauth2/register"), true);
    assert.equal(mockCalls.some(call => call.path.includes("oauth-protected-resource")), true);
    assert.equal(mockCalls.some(call => call.protocol === "2025-06-18"), true);

    const readiness = await fetch(`${base}/api/opusclip/readiness`, { headers: authHeaders });
    const readinessBody = await readiness.json();
    assert.equal(readiness.status, 200, JSON.stringify(readinessBody));
    assert.equal(readinessBody.provider, "opusclip");
    assert.equal(readinessBody.legacyVizard?.replaced, true);
    assert.equal(child.exitCode, null, output.text);

    const jobs = await fetch(`${base}/api/opusclip/jobs`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "submit_project", args: { videoUrl: "https://youtube.com/watch?v=opusclip" } })
    });
    const jobsBody = await jobs.json();
    assert.equal(jobs.status, 200, JSON.stringify(jobsBody));
    assert.equal(jobsBody.outcome?.projectId, "project-opusclip-1");
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
