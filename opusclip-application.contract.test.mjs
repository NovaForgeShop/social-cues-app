import assert from "node:assert/strict";
import test from "node:test";

import { createOpusClipApplication } from "./opusclip-application.mjs";
import {
  normalizeLegacyClippingWorkspace,
  resolveOpusClipConfiguration
} from "./opusclip-integration.mjs";
import { createOpusClipOAuthStateManager } from "./opusclip-oauth-client.mjs";

const metadata = {
  resource: "https://mcp.opus.pro/mcp",
  issuer: "https://focused-horizon-38.authkit.app",
  authorizationEndpoint: "https://focused-horizon-38.authkit.app/oauth2/authorize",
  tokenEndpoint: "https://focused-horizon-38.authkit.app/oauth2/token",
  registrationEndpoint: "https://focused-horizon-38.authkit.app/oauth2/register",
  revocationEndpoint: "https://focused-horizon-38.authkit.app/oauth2/revoke",
  scopesSupported: ["openid", "offline_access"],
  tokenEndpointAuthMethods: ["none"]
};

const advertisedTools = [
  { name: "opusclip_whoami", inputSchema: { type: "object", properties: {} } },
  { name: "opusclip_submit_project", inputSchema: { type: "object", properties: { video_url: { type: "string" } }, required: ["video_url"] } }
];

function fixture({ clientId = "" } = {}) {
  const events = [];
  let refreshCalls = 0;
  const configuration = resolveOpusClipConfiguration({
    OPUSCLIP_MCP_URL: "https://mcp.opus.pro/mcp",
    OPUSCLIP_OAUTH_CLIENT_ID: clientId
  });
  const oauthClient = {
    async discover() { events.push("discover"); return metadata; },
    async registerClient() {
      events.push("register");
      return { clientId: "dcr-client", clientSecret: "", redirectUri: configuration.safeReadiness.callbackUrl, tokenEndpointAuthMethod: "none" };
    },
    authorizationUrl(_discovered, input) {
      events.push("authorization-url");
      return `https://focused-horizon-38.authkit.app/oauth2/authorize?client_id=${input.clientId}&state=${input.state}`;
    },
    async exchangeCode() {
      events.push("exchange");
      return { accessToken: "access", refreshToken: "refresh", tokenType: "Bearer", expiresIn: 3600, scope: "openid" };
    },
    async refresh() {
      refreshCalls += 1;
      events.push("refresh");
      await new Promise(resolve => setTimeout(resolve, 30));
      return { accessToken: "access-rotated", refreshToken: "refresh-rotated", tokenType: "Bearer", expiresIn: 3600, scope: "openid" };
    },
    async revoke() {
      events.push("revoke");
      return { attempted: true, state: "remote_revocation_confirmed" };
    }
  };
  const application = createOpusClipApplication({
    configuration,
    oauthClient,
    mcpClientFactory: () => ({
      async getCurrentUser() {
        return {
          identity: { accountId: "opusclip-org-1", displayName: "Fixture Org", plan: "Pro Beta" },
          tools: advertisedTools
        };
      },
      async callAction() {
        return { outcome: { status: "processing", projectId: "project-1" }, capability: { id: "submit_project", toolName: "opusclip_submit_project" } };
      }
    }),
    stateManager: createOpusClipOAuthStateManager({ secret: "state-secret-for-opusclip-app" }),
    protectToken: value => ({ sealed: String(value) }),
    unprotectToken: value => value?.sealed || ""
  });
  return { application, events, refreshCalls: () => refreshCalls };
}

test("application uses DCR when no pre-registered client exists and stores a verified account", async () => {
  const { application, events } = fixture();
  const ledger = [];
  const started = await application.beginOAuth({
    ledger,
    actorId: "user-a",
    workspaceId: "workspace-a",
    redirectUri: "https://socialcuesapp.com/api/oauth/opusclip/callback"
  });
  assert.equal(events.includes("register"), true);
  assert.match(started.authorizationUrl, /dcr-client/);
  const completed = await application.completeOAuth({
    ledger,
    actorId: "user-a",
    workspaceId: "workspace-a",
    state: started.state,
    code: "fixture-code"
  });
  assert.equal(completed.account.platform, "opusclip");
  assert.equal(completed.account.providerAccountId, "opusclip-org-1");
  assert.equal(completed.account.profile.capabilities.some(item => item.id === "submit_project"), true);
});

test("pre-registered client skips DCR and refresh is single-flight", async () => {
  const { application, events, refreshCalls } = fixture({ clientId: "pre-registered-client" });
  const ledger = [];
  const started = await application.beginOAuth({
    ledger,
    actorId: "user-a",
    workspaceId: "workspace-a",
    redirectUri: "https://socialcuesapp.com/api/oauth/opusclip/callback"
  });
  assert.equal(events.includes("register"), false);
  assert.match(started.authorizationUrl, /pre-registered-client/);
  const completed = await application.completeOAuth({
    ledger,
    actorId: "user-a",
    workspaceId: "workspace-a",
    state: started.state,
    code: "fixture-code"
  });
  const [first, second] = await Promise.all([
    application.refreshAccount(completed.account, { actorId: "user-a", workspaceId: "workspace-a" }),
    application.refreshAccount(completed.account, { actorId: "user-a", workspaceId: "workspace-a" })
  ]);
  assert.equal(refreshCalls(), 1);
  assert.equal(first.credential.sealed, "access-rotated");
  assert.equal(second.credential.sealed, "access-rotated");
});

test("legacy Vizard workspace records load without crashing", () => {
  const model = {
    connectedAccounts: [
      { platform: "vizard", provider: "vizard", status: "connected" },
      null,
      { platform: "opusclip", oauthProvider: "opusclip" }
    ],
    integrations: { vizard: "credential stored" },
    onboarding: { selectedPlatforms: ["youtube", "vizard"] }
  };
  const normalized = normalizeLegacyClippingWorkspace(model);
  assert.equal(normalized.changed, true);
  assert.equal(normalized.model.connectedAccounts.some(account => account.platform === "vizard"), true);
  assert.equal(normalized.model.onboarding.selectedPlatforms.includes("opusclip"), true);
  assert.equal(normalized.model.onboarding.selectedPlatforms.includes("vizard"), false);
  assert.doesNotThrow(() => normalizeLegacyClippingWorkspace(null));
  assert.doesNotThrow(() => normalizeLegacyClippingWorkspace({ connectedAccounts: "nope" }));
});
