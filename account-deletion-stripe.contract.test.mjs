import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { rm } from "node:fs/promises";

const SESSION_SECRET = "account-deletion-stripe-session-secret";
const ENCRYPTION_KEY = "account-deletion-stripe-encryption-key";
const HOSTED_API_KEY = "account-deletion-stripe-hosted-key";
const STRIPE_SECRET = "sk_test_accountdeletion0001";
const STRIPE_WEBHOOK = "whsec_accountdeletion0001";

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
  return true;
}

function hostedFilteredRows(rows, url) {
  const controls = new Set(["select", "order", "limit", "offset", "on_conflict"]);
  return rows.filter(row => {
    for (const [field, expression] of url.searchParams.entries()) {
      if (controls.has(field) || field === "or") continue;
      if (!hostedFilterMatches(row, field, expression)) return false;
    }
    return true;
  });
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

function createHostedMockSupabase({ releaseAvailable = true } = {}) {
  const state = {
    authUsers: new Map(),
    accessTokens: new Map(),
    tables: new Map(),
    archives: [],
    deletedUsers: [],
    releaseAvailable
  };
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
      if (url.pathname.startsWith("/auth/v1/admin/users/") && req.method === "DELETE") {
        const userId = decodeURIComponent(url.pathname.slice("/auth/v1/admin/users/".length));
        state.deletedUsers.push(userId);
        for (const [email, user] of state.authUsers.entries()) {
          if (user.id === userId) state.authUsers.delete(email);
        }
        return hostedJson(res, 200, {});
      }
      if (url.pathname === "/rest/v1/rpc/social_cues_claim_auth_rate_limit" && req.method === "POST") {
        await hostedReadJson(req);
        return hostedJson(res, 200, [{ allowed: true, remaining: 20, retry_after_seconds: 0 }]);
      }
      if (url.pathname === "/rest/v1/rpc/social_cues_release_workspace_stripe_billing" && req.method === "POST") {
        if (!state.releaseAvailable) return hostedJson(res, 404, { code: "PGRST202", message: "Could not find the function public.social_cues_release_workspace_stripe_billing" });
        const body = await hostedReadJson(req);
        const workspaceId = String(body?.p_workspace_id || "");
        const bindings = hostedTable(state, "stripe_billing_bindings");
        const checkouts = hostedTable(state, "stripe_checkout_sessions");
        const archivedBindings = bindings.filter(row => String(row.workspace_id) === workspaceId);
        const archivedCheckouts = checkouts.filter(row => String(row.workspace_id) === workspaceId);
        state.archives.push(...archivedBindings.map(row => ({ ...row, record_kind: "binding" })));
        state.archives.push(...archivedCheckouts.map(row => ({ ...row, record_kind: "checkout" })));
        state.tables.set("stripe_billing_bindings", bindings.filter(row => String(row.workspace_id) !== workspaceId));
        state.tables.set("stripe_checkout_sessions", checkouts.filter(row => String(row.workspace_id) !== workspaceId));
        return hostedJson(res, 200, [{
          archived_bindings: archivedBindings.length,
          archived_checkouts: archivedCheckouts.length,
          deleted_bindings: archivedBindings.length,
          deleted_checkouts: archivedCheckouts.length
        }]);
      }
      if (url.pathname.startsWith("/rest/v1/")) {
        const table = url.pathname.slice("/rest/v1/".length).split("/")[0];
        if (!["stripe_billing_bindings", "stripe_checkout_sessions", "heygen_media_jobs"].includes(table) && !state.tables.has(table) && req.method === "GET") {
          // fall through and create empty tables like the compliance mock
        }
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
          const matches = hostedFilteredRows(rows, url);
          if (table === "workspaces") {
            for (const workspace of matches) {
              const blocked = hostedTable(state, "stripe_billing_bindings").some(row => String(row.workspace_id) === String(workspace.id))
                || hostedTable(state, "stripe_checkout_sessions").some(row => String(row.workspace_id) === String(workspace.id));
              if (blocked) {
                return hostedJson(res, 409, {
                  code: "23503",
                  message: "update or delete on table \"workspaces\" violates foreign key constraint"
                });
              }
            }
          }
          if (table === "media_assets") {
            const remainingJobs = hostedTable(state, "heygen_media_jobs");
            if (matches.some(asset => remainingJobs.some(job => [job.source_asset_id, job.parent_asset_id, job.root_asset_id, job.output_asset_id].includes(asset.id)))) {
              return hostedJson(res, 409, {
                code: "23503",
                message: "update or delete on table \"media_assets\" violates foreign key constraint"
              });
            }
          }
          const matched = new Set(matches);
          state.tables.set(table, rows.filter(row => !matched.has(row)));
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

function createStripeMock({ cancelFails = false } = {}) {
  const state = { cancelFails, canceled: [], expired: [], retrieved: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/v1/subscriptions/sub_synthetic000001" && req.method === "GET") {
      state.retrieved.push(url.pathname);
      return hostedJson(res, 200, {
        id: "sub_synthetic000001",
        customer: "cus_synthetic000001",
        livemode: false,
        status: state.canceled.includes("sub_synthetic000001") ? "canceled" : "active",
        current_period_start: 1_799_000_000,
        current_period_end: 1_801_000_000,
        cancel_at_period_end: false,
        items: { data: [{ price: { id: "price_business000001" } }] }
      });
    }
    if (url.pathname === "/v1/subscriptions/sub_synthetic000001" && req.method === "DELETE") {
      if (state.cancelFails) return hostedJson(res, 500, { error: { message: "cancel failed" } });
      state.canceled.push("sub_synthetic000001");
      return hostedJson(res, 200, {
        id: "sub_synthetic000001",
        customer: "cus_synthetic000001",
        livemode: false,
        status: "canceled",
        current_period_start: 1_799_000_000,
        current_period_end: 1_801_000_000,
        cancel_at_period_end: false,
        items: { data: [{ price: { id: "price_business000001" } }] }
      });
    }
    if (url.pathname === "/v1/checkout/sessions/cs_test_synthetic000001/expire" && req.method === "POST") {
      state.expired.push("cs_test_synthetic000001");
      return hostedJson(res, 200, { id: "cs_test_synthetic000001", livemode: false, status: "expired" });
    }
    return hostedJson(res, 404, { error: { message: "not found" } });
  });
  return { server, state };
}

async function listen(server) {
  const port = await availablePort();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${port}`;
}

async function startHostedApp(dataDir, mockBaseUrl, stripeBaseUrl) {
  const port = await availablePort();
  const guardPath = path.join(dataDir, `guard-${port}.mjs`);
  await writeFile(guardPath, `
const originalFetch = globalThis.fetch;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const stripeBase = ${JSON.stringify(stripeBaseUrl)};
globalThis.fetch = async (input, init = {}) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
  const target = new URL(raw);
  if (target.hostname === "api.stripe.com") {
    return originalFetch(stripeBase + target.pathname + target.search, init);
  }
  if (target.hostname === "oauth2.googleapis.com" && target.pathname === "/revoke") {
    globalThis.__youtubeRevokes = (globalThis.__youtubeRevokes || 0) + 1;
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }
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
      ACCOUNT_SIGNUP_OWNER_EMAILS: "barton.cory.m+billing-delete-success@gmail.com,barton.cory.m+billing-delete-fail@gmail.com,barton.cory.m+billing-delete-rpc@gmail.com,barton.cory.m+billing-delete-heygen@gmail.com",
      SOCIAL_CUES_PROMO_CODES: "[]",
      STRIPE_BILLING_MODE: "test",
      STRIPE_PRICING_CONFIGURATION_VERSION: "2026-09-13",
      STRIPE_TEST_SECRET_KEY: STRIPE_SECRET,
      STRIPE_TEST_WEBHOOK_SECRET: STRIPE_WEBHOOK,
      STRIPE_PRICE_BUSINESS_MONTHLY: "price_business000001",
      STRIPE_PRICE_GROWTH_MONTHLY: "price_growth0000001",
      STRIPE_PRICE_AGENCY_MONTHLY: "price_agency0000001"
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", chunk => { output.text += chunk; });
  child.stderr.on("data", chunk => { output.text += chunk; });
  const base = `http://127.0.0.1:${port}`;
  await waitForServer(base, child, () => output.text);
  return { base, child, output };
}

function sessionCookie(response) {
  const raw = response.headers.get("set-cookie") || "";
  const match = raw.match(/sc_session=([^;]+)/);
  assert.ok(match, `signup did not set a session cookie: ${raw}`);
  return `sc_session=${match[1]}`;
}

function authHeaders(cookie) {
  return {
    Cookie: cookie,
    "Content-Type": "application/json",
    Origin: "https://socialcuesapp.com"
  };
}

async function hostedSignup(base, email) {
  const response = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://socialcuesapp.com" },
    body: JSON.stringify({
      name: "Billing Delete User",
      email,
      password: "compliance-hosted-password-2026",
      workspaceName: "Billing Delete Workspace",
      device: { deviceId: `device-${email}` }
    })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return { ...body, cookie: sessionCookie(response) };
}

function seedBilling(state, workspaceId, ownerUserId) {
  hostedTable(state, "stripe_billing_bindings").push({
    id: crypto.randomUUID(),
    workspace_id: workspaceId,
    stripe_environment: "test",
    stripe_customer_id: "cus_synthetic000001",
    stripe_subscription_id: "sub_synthetic000001",
    stripe_price_id: "price_business000001",
    plan_id: "business",
    subscription_status: "active"
  });
  hostedTable(state, "stripe_checkout_sessions").push({
    id: crypto.randomUUID(),
    workspace_id: workspaceId,
    stripe_environment: "test",
    stripe_session_id: "cs_test_synthetic000001",
    idempotency_key: "checkout-account-deletion-0001",
    requested_plan_id: "business",
    lifecycle_status: "created"
  });
  hostedTable(state, "connected_accounts").push({
    id: crypto.randomUUID(),
    workspace_id: workspaceId,
    user_id: ownerUserId,
    platform: "youtube",
    provider: "youtube",
    status: "connected"
  });
}

test("owner account deletion cancels Stripe billing and releases restrict rows before wiping the workspace", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-billing-delete-success-"));
  const mock = createHostedMockSupabase();
  const stripe = createStripeMock();
  const mockBaseUrl = await listen(mock.server);
  const stripeBaseUrl = await listen(stripe.server);
  let app;
  try {
    app = await startHostedApp(dataDir, mockBaseUrl, stripeBaseUrl);
    const session = await hostedSignup(app.base, "barton.cory.m+billing-delete-success@gmail.com");
    const workspaceId = session.workspace.id;
    seedBilling(mock.state, workspaceId, session.user.id);
    const deleted = await fetch(`${app.base}/api/account/delete`, {
      method: "POST",
      headers: authHeaders(session.cookie),
      body: JSON.stringify({ confirm: "DELETE" })
    });
    const deletedBody = await deleted.json();
    assert.equal(deleted.status, 200, JSON.stringify(deletedBody) + app.output.text);
    assert.equal(deletedBody.deleted, true);
    assert.equal(stripe.state.canceled.includes("sub_synthetic000001"), true);
    assert.equal(stripe.state.expired.includes("cs_test_synthetic000001"), true);
    assert.equal(hostedTable(mock.state, "stripe_billing_bindings").length, 0);
    assert.equal(hostedTable(mock.state, "stripe_checkout_sessions").length, 0);
    assert.equal(mock.state.archives.length, 2);
    assert.equal(hostedTable(mock.state, "workspaces").some(row => String(row.id) === String(workspaceId)), false);
    assert.equal(mock.state.deletedUsers.includes(session.user.id), true);
  } finally {
    await stopChild(app?.child);
    mock.server.close();
    stripe.server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Stripe cancel failure aborts account deletion before connections or workspace rows are wiped", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-billing-delete-fail-"));
  const mock = createHostedMockSupabase();
  const stripe = createStripeMock({ cancelFails: true });
  const mockBaseUrl = await listen(mock.server);
  const stripeBaseUrl = await listen(stripe.server);
  let app;
  try {
    app = await startHostedApp(dataDir, mockBaseUrl, stripeBaseUrl);
    const session = await hostedSignup(app.base, "barton.cory.m+billing-delete-fail@gmail.com");
    const workspaceId = session.workspace.id;
    seedBilling(mock.state, workspaceId, session.user.id);
    const deleted = await fetch(`${app.base}/api/account/delete`, {
      method: "POST",
      headers: authHeaders(session.cookie),
      body: JSON.stringify({ confirm: "DELETE" })
    });
    const deletedBody = await deleted.json();
    assert.equal(deleted.status, 409, JSON.stringify(deletedBody) + app.output.text);
    assert.equal(deletedBody.code, "billing_cancel_failed");
    assert.match(deletedBody.error, /subscription could not be canceled/);
    assert.equal(hostedTable(mock.state, "workspaces").some(row => String(row.id) === String(workspaceId)), true);
    assert.equal(hostedTable(mock.state, "connected_accounts").some(row => String(row.workspace_id) === String(workspaceId)), true);
    assert.equal(hostedTable(mock.state, "stripe_billing_bindings").length, 1);
    assert.equal(mock.state.deletedUsers.length, 0);
    const stillSignedIn = await fetch(`${app.base}/api/model`, {
      headers: { Cookie: session.cookie }
    });
    assert.equal(stillSignedIn.status, 200, await stillSignedIn.text() + app.output.text);
  } finally {
    await stopChild(app?.child);
    mock.server.close();
    stripe.server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("missing billing release RPC aborts deletion before workspace wipe", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-billing-delete-rpc-"));
  const mock = createHostedMockSupabase({ releaseAvailable: false });
  const stripe = createStripeMock();
  const mockBaseUrl = await listen(mock.server);
  const stripeBaseUrl = await listen(stripe.server);
  let app;
  try {
    app = await startHostedApp(dataDir, mockBaseUrl, stripeBaseUrl);
    const session = await hostedSignup(app.base, "barton.cory.m+billing-delete-rpc@gmail.com");
    const workspaceId = session.workspace.id;
    seedBilling(mock.state, workspaceId, session.user.id);
    hostedTable(mock.state, "stripe_billing_bindings")[0].subscription_status = "canceled";
    hostedTable(mock.state, "stripe_billing_bindings")[0].stripe_subscription_id = null;
    hostedTable(mock.state, "stripe_checkout_sessions")[0].lifecycle_status = "completed";
    const deleted = await fetch(`${app.base}/api/account/delete`, {
      method: "POST",
      headers: authHeaders(session.cookie),
      body: JSON.stringify({ confirm: "DELETE" })
    });
    const deletedBody = await deleted.json();
    assert.equal(deleted.status, 409, JSON.stringify(deletedBody) + app.output.text);
    assert.equal(deletedBody.code, "billing_release_failed");
    assert.equal(hostedTable(mock.state, "workspaces").some(row => String(row.id) === String(workspaceId)), true);
    assert.equal(hostedTable(mock.state, "connected_accounts").some(row => String(row.workspace_id) === String(workspaceId)), true);
  } finally {
    await stopChild(app?.child);
    mock.server.close();
    stripe.server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("HeyGen media jobs are removed before media assets during owner deletion", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-billing-delete-heygen-"));
  const mock = createHostedMockSupabase();
  const stripe = createStripeMock();
  const mockBaseUrl = await listen(mock.server);
  const stripeBaseUrl = await listen(stripe.server);
  let app;
  try {
    app = await startHostedApp(dataDir, mockBaseUrl, stripeBaseUrl);
    const session = await hostedSignup(app.base, "barton.cory.m+billing-delete-heygen@gmail.com");
    const workspaceId = session.workspace.id;
    const assetId = crypto.randomUUID();
    hostedTable(mock.state, "media_assets").push({
      id: assetId,
      workspace_id: workspaceId,
      provider: "heygen"
    });
    hostedTable(mock.state, "heygen_media_jobs").push({
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      source_asset_id: assetId
    });
    const deleted = await fetch(`${app.base}/api/account/delete`, {
      method: "POST",
      headers: authHeaders(session.cookie),
      body: JSON.stringify({ confirm: "DELETE" })
    });
    const deletedBody = await deleted.json();
    assert.equal(deleted.status, 200, JSON.stringify(deletedBody) + app.output.text);
    assert.equal(hostedTable(mock.state, "heygen_media_jobs").length, 0);
    assert.equal(hostedTable(mock.state, "media_assets").length, 0);
    assert.equal(hostedTable(mock.state, "workspaces").some(row => String(row.id) === String(workspaceId)), false);
  } finally {
    await stopChild(app?.child);
    mock.server.close();
    stripe.server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
