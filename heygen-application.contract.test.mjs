import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createHeyGenApplication, sanitizeHeyGenApplicationError } from "./heygen-application.mjs";
import { resolveHeyGenConfiguration, HEYGEN_API_BASE, HEYGEN_OAUTH_CALLBACK, heyGenRestOAuthMetadata } from "./heygen-integration.mjs";
import { createHeyGenOAuthStateManager } from "./heygen-oauth-client.mjs";

const metadata = heyGenRestOAuthMetadata();

function fixture({ identityAccountId = "provider-user-a", failIdentity = false, repository = null, createId = () => "account-r48" } = {}) {
  const events = [];
  let apiCalls = 0;
  const configuration = resolveHeyGenConfiguration({
    HEYGEN_API_BASE,
    HEYGEN_INTEGRATION_MODE: "rest-oauth",
    HEYGEN_DOMAIN_WHITELISTED: "true",
    HEYGEN_OAUTH_CLIENT_ID: "client-r48"
  });
  const oauthClient = {
    async discover() { events.push("discover"); return metadata; },
    authorizationUrl(discovered, input) {
      events.push("authorization-url");
      assert.equal(discovered.issuer, metadata.issuer);
      assert.equal(input.clientId, "client-r48");
      assert.match(input.codeChallenge, /^[A-Za-z0-9_-]{43,128}$/);
      return `${metadata.authorizationEndpoint}?state=${encodeURIComponent(input.state)}`;
    },
    async exchangeCode(discovered, input) {
      events.push("exchange");
      assert.equal(discovered.issuer, metadata.issuer);
      assert.equal(input.code, "authorization-code-r48");
      return { accessToken: "access-token-r48", refreshToken: "refresh-token-r48", tokenType: "Bearer", expiresIn: 3600, scope: "openid profile email" };
    },
    async refresh() {
      events.push("refresh-token");
      return { accessToken: "access-token-refreshed", refreshToken: "refresh-token-refreshed", tokenType: "Bearer", expiresIn: 7200, scope: "openid profile email" };
    },
    async revoke(discovered, input) {
      events.push("revoke");
      assert.equal(discovered.revocationEndpoint, metadata.revocationEndpoint);
      assert.match(input.token, /^access-token-(?:r48|refreshed)$/u);
      return { attempted: true, state: "remote_revocation_confirmed" };
    }
  };
  const apiClientFactory = accessToken => ({
    async getCurrentUser() {
      events.push(`current-user:${accessToken}`);
      apiCalls += 1;
      if (failIdentity) throw new Error("identity fixture failed");
      return {
        identity: { accountId: identityAccountId, displayName: "Fixture Creator", plan: "Creator", credits: { available: true, remaining: 23 } },
        tools: [{ toolName: "get_v3_users_me" }, { toolName: "post_v3_video_agents" }]
      };
    },
    async callAction(action, args) {
      events.push(`action:${action}`);
      apiCalls += 1;
      return {
        outcome: { status: "processing", providerJobId: "provider-job-r48", sessionId: "session-r48" },
        capability: { id: action, toolName: "post_v3_video_agents" },
        receivedArgs: args
      };
    }
  });
  const protectToken = value => ({ sealed: Buffer.from(String(value)).toString("base64url") });
  const unprotectToken = value => value?.sealed ? Buffer.from(value.sealed, "base64url").toString("utf8") : "";
  const stateManager = createHeyGenOAuthStateManager({
    secret: "heygen-application-state-secret",
    protectVerifier: protectToken,
    unprotectVerifier: unprotectToken
  });
  const application = createHeyGenApplication({
    configuration,
    oauthClient,
    apiClientFactory,
    stateManager,
    protectToken,
    unprotectToken,
    repository,
    persistStateLedger: async ({ reason }) => { events.push(reason); },
    clock: () => new Date("2026-09-13T12:00:00.000Z"),
    createId
  });
  return { application, events, counts: () => ({ apiCalls }) };
}

test("full mocked OAuth lifecycle verifies identity before returning protected account storage", async () => {
  const { application, events, counts } = fixture();
  const ledger = [];
  const started = await application.beginOAuth({ ledger, actorId: "user-a", workspaceId: "workspace-a" });
  assert.equal(started.callbackUrl, HEYGEN_OAUTH_CALLBACK);
  assert.equal(new URL(started.authorizationUrl).origin, "https://app.heygen.com");
  assert.equal(ledger.length, 1);

  const completed = await application.completeOAuth({
    ledger,
    actorId: "user-a",
    workspaceId: "workspace-a",
    state: started.state,
    code: "authorization-code-r48"
  });
  assert.equal(ledger.length, 0);
  assert.equal(completed.account.providerAccountId, "provider-user-a");
  assert.equal(completed.account.ownerUserId, "user-a");
  assert.equal(completed.account.workspaceId, "workspace-a");
  assert.equal(completed.account.profile.billingRelationship, "customer-owned-heygen-plan");
  assert.equal(completed.account.profile.credits.remaining, 23);
  assert.equal(completed.capabilities.some(item => item.id === "current_user"), true);
  assert.equal(completed.capabilities.some(item => item.id === "ai_clipping"), true);
  const serialized = JSON.stringify(completed.account);
  assert.equal(serialized.includes("access-token-r48"), false);
  assert.equal(serialized.includes("refresh-token-r48"), false);
  assert.equal(events.indexOf("heygen-oauth-state-consumed") < events.indexOf("exchange"), true);
  assert.equal(events.indexOf("exchange") < events.indexOf("current-user:access-token-r48"), true);
  assert.equal(counts().apiCalls, 1);
  assert.equal(application.readiness({ account: completed.account }).generation.ready, true);
});

test("durable OAuth completion is digest-backed and replays without a second provider exchange", async () => {
  let issuedState = null;
  let committedAccount = null;
  let completed = false;
  const repository = {
    async issueOAuthState(input) { issuedState = input; return { issued: true }; },
    async consumeOAuthState(input) {
      assert.equal(input.stateDigest, issuedState.stateDigest);
      if (completed) return { replayed: true, account: committedAccount, capabilities: committedAccount.profile.capabilities };
      return {
        replayed: false,
        stateDigest: issuedState.stateDigest,
        verifier: issuedState.protectedVerifier,
        metadata: issuedState.metadata
      };
    },
    async commitConnection(input) {
      assert.equal(input.stateDigest, issuedState.stateDigest);
      completed = true;
      committedAccount = input.account;
      return { replayed: false, account: committedAccount };
    }
  };
  const durable = fixture({
    repository,
    createId: () => "33333333-3333-4333-8333-333333333333"
  });
  const started = await durable.application.beginOAuth({
    actorId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222"
  });
  assert.equal(issuedState.stateDigest.length, 43);
  assert.equal(JSON.stringify(issuedState).includes(started.state), false);
  const first = await durable.application.completeOAuth({
    actorId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    state: started.state,
    code: "authorization-code-r48"
  });
  const replay = await durable.application.completeOAuth({
    actorId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    state: started.state,
    code: "authorization-code-r48"
  });
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.account.id, first.account.id);
  assert.equal(durable.events.filter(event => event === "exchange").length, 1);
  assert.equal(durable.counts().apiCalls, 1);
});

test("refresh re-verifies the same current-user account and rejects account switching", async () => {
  const originalFixture = fixture();
  const ledger = [];
  const started = await originalFixture.application.beginOAuth({ ledger, actorId: "user-a", workspaceId: "workspace-a" });
  const completed = await originalFixture.application.completeOAuth({ ledger, actorId: "user-a", workspaceId: "workspace-a", state: started.state, code: "authorization-code-r48" });
  const refreshed = await originalFixture.application.refreshAccount(completed.account);
  assert.equal(refreshed.providerAccountId, completed.account.providerAccountId);
  assert.equal(JSON.stringify(refreshed).includes("access-token-refreshed"), false);
  assert.equal(refreshed.connectionEvidence, "HeyGen access refreshed and current-user identity reverified.");

  const switched = fixture({ identityAccountId: "provider-user-b" });
  await assert.rejects(switched.application.refreshAccount(completed.account), error => error.code === "heygen_account_changed");
});

test("disconnect revokes through REST metadata and action calls remain allowlisted", async () => {
  const { application, events } = fixture();
  const ledger = [];
  const started = await application.beginOAuth({ ledger, actorId: "user-a", workspaceId: "workspace-a" });
  const completed = await application.completeOAuth({ ledger, actorId: "user-a", workspaceId: "workspace-a", state: started.state, code: "authorization-code-r48" });
  const invocation = await application.invokeAccountAction(completed.account, {
    action: "prompt_to_video",
    args: { prompt: "Product launch" },
    operationId: "operation-r48"
  });
  assert.deepEqual(invocation, {
    outcome: { status: "processing", providerJobId: "provider-job-r48", sessionId: "session-r48" },
    capability: { id: "prompt_to_video", toolName: "post_v3_video_agents" }
  });
  const disconnected = await application.disconnect(completed.account);
  assert.deepEqual(disconnected.remoteRevocation, { attempted: true, state: "remote_revocation_confirmed" });
  assert.equal(events.includes("revoke"), true);
});

test("unconfigured production stays gated", async () => {
  const configuration = resolveHeyGenConfiguration({});
  const application = createHeyGenApplication({
    configuration,
    oauthClient: { discover: async () => metadata, authorizationUrl: () => "", exchangeCode: async () => ({}), refresh: async () => ({}), revoke: async () => ({}) },
    apiClientFactory: () => ({ getCurrentUser: async () => ({}), callAction: async () => ({}) }),
    stateManager: createHeyGenOAuthStateManager({ secret: "heygen-application-state-secret" }),
    protectToken: value => value,
    unprotectToken: value => value
  });
  await assert.rejects(application.beginOAuth({ ledger: [], actorId: "user-a", workspaceId: "workspace-a" }), error => error.status === 503);
});

test("server and UI expose authenticated workspace routes without a HeyGen credential form", () => {
  const server = fs.readFileSync("server.mjs", "utf8");
  const html = fs.readFileSync("social-cues-app.html", "utf8");
  const vercel = JSON.parse(fs.readFileSync("vercel.json", "utf8"));
  assert.match(server, /async function heygenRequestContext[\s\S]*?sessionFromRequest[\s\S]*?hasActiveAppAccess[\s\S]*?ensureUserWorkspace/);
  for (const route of [
    "/api/heygen/readiness",
    "/api/heygen/account",
    "/api/oauth/heygen/start",
    "/api/oauth/heygen/callback",
    "/api/heygen/refresh",
    "/api/heygen/disconnect",
    "/api/heygen/jobs",
    "/api/heygen/versions",
    "/api/heygen/clipping"
  ]) assert.equal(server.includes(route), true, `${route} must be present`);
  assert.match(server, /confirmPersistedProviderAccount\([\s\S]*?"heygen"/);
  const callback = server.match(/url\.pathname === "\/api\/oauth\/heygen\/callback"[\s\S]*?return html\(res, 200, oauthReturnBody\("HeyGen"/)?.[0] || "";
  assert.match(callback, /renewOAuthReturnSession\([\s\S]*?context\.session/);
  const providerStack = server.match(/const providerServiceStack = \[[\s\S]*?\n\];/)?.[0] || "";
  const setupFields = server.match(/function providerSetupFields\(\)[\s\S]*?\n\}/)?.[0] || "";
  const integrationStack = html.match(/const integrationStack = \[[\s\S]*?\n    \];/)?.[0] || "";
  assert.match(providerStack, /id: "heygen"[\s\S]*?HEYGEN_DOMAIN_WHITELISTED[\s\S]*?\/api\/heygen\/readiness/);
  assert.match(setupFields, /"heygen"[\s\S]*?Customer billing boundary/);
  assert.match(integrationStack, /id: "heygen"[\s\S]*?\/api\/heygen\/readiness/);
  const heygenCard = html.match(/function renderHeygenAccountCard[\s\S]*?\n\s*function renderAccounts/)?.[0] || "";
  assert.match(heygenCard, /supportedTools/);
  assert.match(heygenCard, /data-heygen-workflow/);
  assert.doesNotMatch(heygenCard, /type="password"|name="apiKey"/);
  assert.equal(JSON.stringify(vercel).includes("server.mjs"), true);
  assert.equal(JSON.stringify(vercel).includes("api/server.mjs"), false);
});

test("unexpected application failures are sanitized", () => {
  const secret = "application-secret-fixture";
  const failure = sanitizeHeyGenApplicationError(new Error(secret));
  assert.equal(JSON.stringify(failure).includes(secret), false);
  assert.deepEqual(failure, { ok: false, code: "heygen_unavailable", error: "HeyGen is temporarily unavailable.", status: 503 });
});
