import crypto from "node:crypto";
import {
  classifyOpusClipTools,
  opusClipReadiness
} from "./opusclip-integration.mjs";
import { createOpusClipPkce } from "./opusclip-oauth-client.mjs";

export class OpusClipApplicationError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "OpusClipApplicationError";
    this.code = code;
    this.status = status;
  }
}

function appError(code, message, status = 400) {
  return new OpusClipApplicationError(code, message, status);
}

function clean(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function safeMetadata(metadata = {}) {
  return {
    resource: metadata.resource,
    issuer: metadata.issuer,
    authorizationEndpoint: metadata.authorizationEndpoint,
    tokenEndpoint: metadata.tokenEndpoint,
    registrationEndpoint: metadata.registrationEndpoint || null,
    revocationEndpoint: metadata.revocationEndpoint || null,
    scopesSupported: [...(metadata.scopesSupported || [])],
    tokenEndpointAuthMethods: [...(metadata.tokenEndpointAuthMethods || [])]
  };
}

export function createOpusClipApplication({
  configuration,
  oauthClient,
  mcpClientFactory,
  stateManager,
  protectToken,
  unprotectToken,
  persistStateLedger = async () => {},
  loadRegisteredClient = async () => null,
  saveRegisteredClient = async () => {},
  clock = () => new Date(),
  createId = prefix => prefix + "-" + crypto.randomBytes(12).toString("base64url")
} = {}) {
  if (!configuration?.safeReadiness || !configuration?.internal) throw new TypeError("OpusClip configuration is required");
  if (!oauthClient || typeof mcpClientFactory !== "function" || !stateManager) throw new TypeError("OpusClip OAuth and MCP clients are required");
  if (typeof protectToken !== "function" || typeof unprotectToken !== "function") throw new TypeError("OpusClip token protection is required");

  const refreshFlights = new Map();

  function readiness({ account = null } = {}) {
    return opusClipReadiness({ configuration, account });
  }

  async function resolveClientCredentials(metadata, redirectUri) {
    if (configuration.internal.clientId) {
      return {
        clientId: configuration.internal.clientId,
        clientSecret: configuration.internal.clientSecret || ""
      };
    }
    const stored = await loadRegisteredClient();
    if (stored?.clientId && (!stored.redirectUri || stored.redirectUri === redirectUri)) {
      return {
        clientId: stored.clientId,
        clientSecret: stored.clientSecret ? unprotectToken(stored.clientSecret) : ""
      };
    }
    const registered = await oauthClient.registerClient(metadata, { redirectUri });
    await saveRegisteredClient({
      clientId: registered.clientId,
      clientSecret: registered.clientSecret ? protectToken(registered.clientSecret) : null,
      redirectUri: registered.redirectUri,
      tokenEndpointAuthMethod: registered.tokenEndpointAuthMethod
    });
    return { clientId: registered.clientId, clientSecret: registered.clientSecret || "" };
  }

  async function beginOAuth({ ledger, actorId, workspaceId, scopes = [], state: suppliedState = "", verifier = "", redirectUri = "" } = {}) {
    if (configuration.safeReadiness.state !== "oauth_discovery_required") {
      throw appError(configuration.safeReadiness.state, "OpusClip OAuth remains unavailable until token encryption is configured.", 503);
    }
    const metadata = await oauthClient.discover();
    const callback = String(redirectUri || configuration.safeReadiness.callbackUrl || "");
    const credentials = await resolveClientCredentials(metadata, callback);
    const pkce = verifier
      ? { verifier: String(verifier), challenge: crypto.createHash("sha256").update(String(verifier)).digest("base64url") }
      : createOpusClipPkce();
    const storedMetadata = { ...safeMetadata(metadata), redirectUri: callback };
    const issueInput = {
      actorId,
      workspaceId,
      verifier: pkce.verifier,
      metadata: storedMetadata,
      state: suppliedState
    };
    const state = stateManager.issue(ledger, issueInput);
    await persistStateLedger({ ledger, actorId, workspaceId, reason: "opusclip-oauth-state-issued" });
    return {
      authorizationUrl: oauthClient.authorizationUrl(metadata, {
        clientId: credentials.clientId,
        state,
        codeChallenge: pkce.challenge,
        scopes: scopes.length ? scopes : metadata.scopesSupported,
        redirectUri: callback
      }),
      state,
      callbackUrl: callback || configuration.safeReadiness.callbackUrl,
      metadata: safeMetadata(metadata),
      clientId: credentials.clientId
    };
  }

  async function completeOAuth({ ledger, actorId, workspaceId, state, code } = {}) {
    const consumed = stateManager.consume(ledger, { actorId, workspaceId, state });
    await persistStateLedger({ ledger, actorId, workspaceId, reason: "opusclip-oauth-state-consumed" });
    const credentials = await resolveClientCredentials(consumed.metadata, consumed.metadata.redirectUri || configuration.safeReadiness.callbackUrl);
    const token = await oauthClient.exchangeCode(consumed.metadata, {
      code,
      verifier: consumed.verifier,
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret
    });
    if (String(token.tokenType || "Bearer").toLowerCase() !== "bearer") {
      throw appError("opusclip_token_type_invalid", "OpusClip returned an unsupported access-token type.", 502);
    }
    const mcp = mcpClientFactory(token.accessToken);
    const { identity, tools: advertisedTools } = await mcp.getCurrentUser();
    const capabilities = classifyOpusClipTools(advertisedTools);
    if (!capabilities.some(item => item.id === "current_user")) {
      throw appError("opusclip_identity_capability_missing", "OpusClip did not advertise an account-identity capability.", 502);
    }
    const now = clock();
    const account = {
      id: createId("acct-opusclip"),
      platform: "opusclip",
      oauthProvider: "opusclip",
      providerAccountId: identity.accountId,
      name: identity.displayName || "OpusClip",
      displayName: identity.displayName || "OpusClip",
      handle: identity.displayName || "OpusClip",
      status: "connected",
      connectedAt: now.toISOString(),
      credentialUpdatedAt: now.toISOString(),
      ownerUserId: actorId,
      workspaceId,
      tokenType: "Bearer",
      tokenExpiresAt: token.expiresIn ? new Date(now.getTime() + token.expiresIn * 1000).toISOString() : null,
      credential: protectToken(token.accessToken),
      refreshCredential: token.refreshToken ? protectToken(token.refreshToken) : null,
      scopes: String(token.scope || "").split(/\s+/).filter(Boolean),
      profile: {
        plan: identity.plan || "",
        advertisedTools: advertisedTools.slice(0, 250).map(tool => ({ name: clean(tool.name, 160) })),
        capabilities: capabilities.map(item => ({ id: item.id, label: item.label, toolName: item.toolName })),
        oauthMetadata: safeMetadata(consumed.metadata),
        billingRelationship: "customer-owned-opusclip-plan"
      },
      connectionEvidence: "Authenticated OpusClip current-user identity and advertised MCP capabilities verified."
    };
    return { account, capabilities };
  }

  async function cancelOAuth({ ledger, actorId, workspaceId, state } = {}) {
    stateManager.consume(ledger, { actorId, workspaceId, state });
    await persistStateLedger({ ledger, actorId, workspaceId, reason: "opusclip-oauth-state-cancelled" });
    return { ok: true };
  }

  async function refreshAccount(account, { actorId, workspaceId } = {}) {
    if (!account || account.platform !== "opusclip" || account.oauthProvider !== "opusclip") {
      throw appError("opusclip_account_required", "Connect OpusClip before refreshing access.", 409);
    }
    const flightKey = `${workspaceId || account.workspaceId || ""}:${account.id || account.providerAccountId || ""}`;
    if (refreshFlights.has(flightKey)) return refreshFlights.get(flightKey);
    const flight = (async () => {
      const metadata = account.profile?.oauthMetadata;
      const refreshToken = unprotectToken(account.refreshCredential);
      const credentials = await resolveClientCredentials(metadata, metadata?.redirectUri || configuration.safeReadiness.callbackUrl);
      const token = await oauthClient.refresh(metadata, {
        refreshToken,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret
      });
      const mcp = mcpClientFactory(token.accessToken);
      const { identity, tools: advertisedTools } = await mcp.getCurrentUser();
      if (String(identity.accountId) !== String(account.providerAccountId)) {
        throw appError("opusclip_account_changed", "OpusClip refreshed a different account. Reconnect explicitly.", 409);
      }
      const now = clock();
      const capabilities = classifyOpusClipTools(advertisedTools);
      return {
        ...account,
        status: "connected",
        credential: protectToken(token.accessToken),
        refreshCredential: token.refreshToken ? protectToken(token.refreshToken) : account.refreshCredential,
        credentialUpdatedAt: now.toISOString(),
        tokenExpiresAt: token.expiresIn ? new Date(now.getTime() + token.expiresIn * 1000).toISOString() : account.tokenExpiresAt || null,
        scopes: String(token.scope || "").split(/\s+/).filter(Boolean),
        profile: {
          ...(account.profile || {}),
          plan: identity.plan || "",
          advertisedTools: advertisedTools.slice(0, 250).map(tool => ({ name: clean(tool.name, 160) })),
          capabilities: capabilities.map(item => ({ id: item.id, label: item.label, toolName: item.toolName }))
        },
        connectionEvidence: "OpusClip access refreshed and current-user identity reverified."
      };
    })().finally(() => {
      refreshFlights.delete(flightKey);
    });
    refreshFlights.set(flightKey, flight);
    return flight;
  }

  async function disconnect(account) {
    const token = unprotectToken(account?.credential);
    let remoteRevocation = { attempted: false, state: "remote_revocation_unavailable" };
    if (token) {
      try {
        const credentials = await resolveClientCredentials(account.profile?.oauthMetadata, account.profile?.oauthMetadata?.redirectUri || configuration.safeReadiness.callbackUrl);
        remoteRevocation = await oauthClient.revoke(account.profile?.oauthMetadata, {
          token,
          clientId: credentials.clientId,
          clientSecret: credentials.clientSecret
        });
      } catch {
        remoteRevocation = { attempted: true, state: "remote_revocation_failed" };
      }
    }
    return { remoteRevocation, replayed: false };
  }

  async function invokeAccountAction(account, { action, args = {}, operationId } = {}) {
    if (!account || account.platform !== "opusclip" || account.oauthProvider !== "opusclip") {
      throw appError("opusclip_account_required", "Connect OpusClip before using clipping tools.", 409);
    }
    const accessToken = unprotectToken(account.credential);
    if (!accessToken) throw appError("opusclip_token_unavailable", "Reconnect OpusClip before using clipping tools.", 409);
    const mcp = mcpClientFactory(accessToken);
    const invocation = await mcp.callAction(action, { ...args, operationId });
    return {
      outcome: invocation.outcome,
      capability: {
        id: invocation.capability.id,
        toolName: invocation.capability.toolName
      }
    };
  }

  return Object.freeze({
    readiness,
    beginOAuth,
    cancelOAuth,
    completeOAuth,
    refreshAccount,
    disconnect,
    invokeAccountAction
  });
}

export function sanitizeOpusClipApplicationError(error) {
  return Object.freeze({
    ok: false,
    code: error instanceof OpusClipApplicationError ? error.code : clean(error?.code || "opusclip_unavailable", 100),
    error: error instanceof OpusClipApplicationError ? error.message : "OpusClip is temporarily unavailable.",
    status: error instanceof OpusClipApplicationError ? error.status : Number(error?.status || 503)
  });
}
