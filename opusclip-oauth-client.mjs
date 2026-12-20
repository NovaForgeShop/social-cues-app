import crypto from "node:crypto";
import {
  OPUSCLIP_MCP_ENDPOINT,
  OPUSCLIP_OAUTH_CALLBACK,
  resolveOpusClipMcpUrl
} from "./opusclip-integration.mjs";

const metadataMaxBytes = 64 * 1024;
const tokenMaxBytes = 64 * 1024;
const registrationMaxBytes = 64 * 1024;
const stateLifetimeMs = 10 * 60 * 1000;

export class OpusClipOAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "OpusClipOAuthError";
    this.code = code;
    this.status = status;
  }
}

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function oauthError(code, message, status = 400) {
  return new OpusClipOAuthError(code, message, status);
}

function isAllowedResourceHost(hostname = "") {
  return String(hostname).toLowerCase() === "mcp.opus.pro";
}

function isAllowedIssuerHost(hostname = "") {
  const host = String(hostname).toLowerCase();
  return host === "opus.pro"
    || host.endsWith(".opus.pro")
    || host === "authkit.app"
    || host.endsWith(".authkit.app");
}

function strictHttpsUrl(value, { resource = false, issuerOrigin = "", endpoint = OPUSCLIP_MCP_ENDPOINT } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw oauthError("oauth_metadata_invalid", "OpusClip OAuth metadata returned an invalid URL.", 502);
  }
  const hostAllowed = resource ? isAllowedResourceHost(url.hostname) : isAllowedIssuerHost(url.hostname);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !hostAllowed) {
    throw oauthError("oauth_metadata_invalid", "OpusClip OAuth metadata returned an unapproved URL.", 502);
  }
  if (resource && url.href.replace(/\/+$/, "") !== resolveOpusClipMcpUrl(endpoint)) {
    throw oauthError("oauth_resource_mismatch", "OpusClip OAuth metadata described a different MCP resource.", 502);
  }
  if (issuerOrigin && url.origin !== issuerOrigin) {
    throw oauthError("oauth_endpoint_origin_mismatch", "OpusClip OAuth metadata crossed an unapproved issuer boundary.", 502);
  }
  return url;
}

function protectedResourceMetadataUrl(endpoint = OPUSCLIP_MCP_ENDPOINT) {
  const resource = strictHttpsUrl(endpoint, { resource: true, endpoint });
  const suffix = resource.pathname === "/" ? "" : resource.pathname.replace(/^\//, "");
  return new URL(`/.well-known/oauth-protected-resource/${suffix}`, resource.origin).href;
}

function authorizationServerMetadataUrl(issuer, endpoint) {
  const issuerUrl = strictHttpsUrl(issuer, { endpoint });
  const suffix = issuerUrl.pathname === "/" ? "" : issuerUrl.pathname.replace(/^\//, "");
  const path = suffix
    ? `/.well-known/oauth-authorization-server/${suffix}`
    : "/.well-known/oauth-authorization-server";
  return new URL(path, issuerUrl.origin).href;
}

async function boundedJson(response, maxBytes, code) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw oauthError(code, "OpusClip returned an oversized OAuth response.", 502);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxBytes) throw oauthError(code, "OpusClip returned an oversized OAuth response.", 502);
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid object");
    return parsed;
  } catch {
    throw oauthError(code, "OpusClip returned an invalid OAuth response.", 502);
  }
}

async function fetchMetadata(fetchImpl, url) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error"
  });
  if (!response.ok) throw oauthError("oauth_discovery_failed", "OpusClip OAuth discovery is unavailable.", 503);
  return boundedJson(response, metadataMaxBytes, "oauth_metadata_invalid");
}

function approvedOpusClipCallback(value = OPUSCLIP_OAUTH_CALLBACK) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw oauthError("oauth_callback_invalid", "The OpusClip OAuth callback must use the approved Social Cues URL.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/api/oauth/opusclip/callback") {
    throw oauthError("oauth_callback_invalid", "The OpusClip OAuth callback must use the approved Social Cues URL.");
  }
  return `${url.origin}${url.pathname}`;
}

function boundedOpusClipExpiresIn(value) {
  const seconds = Number(value);
  const maxSeconds = 30 * 24 * 60 * 60;
  if (!Number.isFinite(seconds) || seconds < 60 || seconds > maxSeconds) return null;
  return Math.round(seconds);
}

export function createOpusClipOAuthClient({
  fetchImpl = globalThis.fetch,
  endpoint = OPUSCLIP_MCP_ENDPOINT,
  callbackUrl = OPUSCLIP_OAUTH_CALLBACK
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  const canonicalEndpoint = resolveOpusClipMcpUrl(endpoint);
  strictHttpsUrl(canonicalEndpoint, { resource: true, endpoint: canonicalEndpoint });
  const canonicalCallback = approvedOpusClipCallback(callbackUrl);

  async function discover() {
    const resourceDocument = await fetchMetadata(fetchImpl, protectedResourceMetadataUrl(canonicalEndpoint));
    const resource = strictHttpsUrl(resourceDocument.resource, { resource: true, endpoint: canonicalEndpoint });
    const issuers = Array.isArray(resourceDocument.authorization_servers)
      ? resourceDocument.authorization_servers.map(value => strictHttpsUrl(value, { endpoint: canonicalEndpoint }).href.replace(/\/$/, ""))
      : [];
    if (!issuers.length) throw oauthError("oauth_issuer_missing", "OpusClip OAuth discovery did not advertise an authorization server.", 502);
    const issuer = issuers[0];
    const authorizationDocument = await fetchMetadata(fetchImpl, authorizationServerMetadataUrl(issuer, canonicalEndpoint));
    const issuerUrl = strictHttpsUrl(authorizationDocument.issuer, { endpoint: canonicalEndpoint });
    if (issuerUrl.href.replace(/\/$/, "") !== issuer) {
      throw oauthError("oauth_issuer_mismatch", "OpusClip OAuth issuer metadata did not match discovery.", 502);
    }
    const authorizationEndpoint = strictHttpsUrl(authorizationDocument.authorization_endpoint, { issuerOrigin: issuerUrl.origin, endpoint: canonicalEndpoint }).href;
    const tokenEndpoint = strictHttpsUrl(authorizationDocument.token_endpoint, { issuerOrigin: issuerUrl.origin, endpoint: canonicalEndpoint }).href;
    const registrationEndpoint = authorizationDocument.registration_endpoint
      ? strictHttpsUrl(authorizationDocument.registration_endpoint, { issuerOrigin: issuerUrl.origin, endpoint: canonicalEndpoint }).href
      : null;
    const revocationEndpoint = authorizationDocument.revocation_endpoint
      ? strictHttpsUrl(authorizationDocument.revocation_endpoint, { issuerOrigin: issuerUrl.origin, endpoint: canonicalEndpoint }).href
      : null;
    const challengeMethods = Array.isArray(authorizationDocument.code_challenge_methods_supported)
      ? authorizationDocument.code_challenge_methods_supported.map(String)
      : [];
    if (!challengeMethods.includes("S256")) {
      throw oauthError("oauth_pkce_unsupported", "OpusClip OAuth discovery did not advertise PKCE S256.", 503);
    }
    return Object.freeze({
      resource: resource.href.replace(/\/+$/, ""),
      issuer: issuerUrl.href.replace(/\/$/, ""),
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint,
      revocationEndpoint,
      scopesSupported: Array.isArray(authorizationDocument.scopes_supported)
        ? authorizationDocument.scopes_supported.map(value => cleanText(value, 120)).filter(Boolean).slice(0, 50)
        : [],
      tokenEndpointAuthMethods: Array.isArray(authorizationDocument.token_endpoint_auth_methods_supported)
        ? authorizationDocument.token_endpoint_auth_methods_supported.map(String).slice(0, 20)
        : []
    });
  }

  async function registerClient(metadata, { redirectUri = "", clientName = "Social Cues" } = {}) {
    if (!metadata?.registrationEndpoint) {
      throw oauthError("oauth_registration_unavailable", "OpusClip OAuth discovery did not advertise Dynamic Client Registration.", 503);
    }
    const issuerOrigin = strictHttpsUrl(metadata.issuer, { endpoint: canonicalEndpoint }).origin;
    const registrationEndpoint = strictHttpsUrl(metadata.registrationEndpoint, { issuerOrigin, endpoint: canonicalEndpoint }).href;
    const redirect = approvedOpusClipCallback(redirectUri || canonicalCallback);
    const authMethods = new Set(metadata.tokenEndpointAuthMethods || []);
    const tokenEndpointAuthMethod = authMethods.has("none") || !authMethods.size
      ? "none"
      : authMethods.has("client_secret_post")
        ? "client_secret_post"
        : "client_secret_basic";
    const response = await fetchImpl(registrationEndpoint, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: cleanText(clientName, 120) || "Social Cues",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: tokenEndpointAuthMethod,
        application_type: "web"
      }),
      redirect: "error"
    });
    const payload = await boundedJson(response, registrationMaxBytes, "oauth_registration_invalid");
    if (!response.ok) throw oauthError("oauth_registration_failed", "OpusClip Dynamic Client Registration was rejected.", 502);
    const clientId = cleanText(payload.client_id, 500);
    if (!clientId) throw oauthError("oauth_registration_invalid", "OpusClip Dynamic Client Registration did not return a client id.", 502);
    return Object.freeze({
      clientId,
      clientSecret: cleanText(payload.client_secret, 2000),
      tokenEndpointAuthMethod: cleanText(payload.token_endpoint_auth_method || tokenEndpointAuthMethod, 40),
      redirectUri: redirect
    });
  }

  function authorizationUrl(metadata, { clientId, state, codeChallenge, scopes = [], redirectUri = "" } = {}) {
    const endpointUrl = strictHttpsUrl(metadata?.authorizationEndpoint, {
      issuerOrigin: strictHttpsUrl(metadata?.issuer, { endpoint: canonicalEndpoint }).origin,
      endpoint: canonicalEndpoint
    });
    if (!cleanText(clientId, 500) || !cleanText(state, 4000) || !/^[A-Za-z0-9_-]{43,128}$/.test(String(codeChallenge || ""))) {
      throw oauthError("oauth_start_invalid", "OpusClip OAuth could not start with incomplete PKCE state.");
    }
    const redirect = approvedOpusClipCallback(redirectUri || metadata?.redirectUri || canonicalCallback);
    const supported = new Set(Array.isArray(metadata.scopesSupported) ? metadata.scopesSupported : []);
    const requestedScopes = (Array.isArray(scopes) ? scopes : []).map(String).filter(scope => !supported.size || supported.has(scope));
    endpointUrl.searchParams.set("response_type", "code");
    endpointUrl.searchParams.set("client_id", cleanText(clientId, 500));
    endpointUrl.searchParams.set("redirect_uri", redirect);
    endpointUrl.searchParams.set("state", state);
    endpointUrl.searchParams.set("code_challenge", codeChallenge);
    endpointUrl.searchParams.set("code_challenge_method", "S256");
    endpointUrl.searchParams.set("resource", canonicalEndpoint);
    if (requestedScopes.length) endpointUrl.searchParams.set("scope", requestedScopes.join(" "));
    return endpointUrl.href;
  }

  async function tokenRequest(metadata, form, { clientId, clientSecret = "" } = {}) {
    const issuerOrigin = strictHttpsUrl(metadata?.issuer, { endpoint: canonicalEndpoint }).origin;
    const tokenEndpoint = strictHttpsUrl(metadata?.tokenEndpoint, { issuerOrigin, endpoint: canonicalEndpoint }).href;
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    };
    const authMethods = new Set(metadata?.tokenEndpointAuthMethods || []);
    if (clientSecret && authMethods.has("client_secret_basic")) {
      headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    } else {
      form.set("client_id", clientId);
      if (clientSecret) form.set("client_secret", clientSecret);
    }
    const response = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers,
      body: form.toString(),
      redirect: "error"
    });
    const payload = await boundedJson(response, tokenMaxBytes, "oauth_token_response_invalid");
    if (!response.ok) throw oauthError("oauth_token_exchange_failed", "OpusClip OAuth did not accept the authorization grant.", 502);
    const accessToken = cleanText(payload.access_token, 8192);
    if (!accessToken) throw oauthError("oauth_token_missing", "OpusClip OAuth did not return an access token.", 502);
    const expiresIn = boundedOpusClipExpiresIn(payload.expires_in);
    if (!expiresIn) throw oauthError("oauth_token_expiry_invalid", "OpusClip OAuth returned an unusable expiry.", 502);
    return {
      accessToken,
      refreshToken: cleanText(payload.refresh_token, 8192),
      tokenType: cleanText(payload.token_type || "Bearer", 40),
      expiresIn,
      scope: cleanText(payload.scope, 4000)
    };
  }

  async function exchangeCode(metadata, { code, verifier, clientId, clientSecret = "" } = {}) {
    if (!cleanText(code, 8192) || !/^[A-Za-z0-9._~-]{43,128}$/.test(String(verifier || ""))) {
      throw oauthError("oauth_callback_invalid", "OpusClip OAuth returned an incomplete authorization grant.");
    }
    const redirect = approvedOpusClipCallback(metadata?.redirectUri || canonicalCallback);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: canonicalEndpoint
    });
    return tokenRequest(metadata, form, { clientId, clientSecret });
  }

  async function refresh(metadata, { refreshToken, clientId, clientSecret = "" } = {}) {
    if (!cleanText(refreshToken, 8192)) throw oauthError("oauth_refresh_missing", "Reconnect OpusClip to renew access.", 409);
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      resource: canonicalEndpoint
    });
    return tokenRequest(metadata, form, { clientId, clientSecret });
  }

  async function revoke(metadata, { token, clientId, clientSecret = "" } = {}) {
    if (!metadata?.revocationEndpoint) return { attempted: false, state: "remote_revocation_unavailable" };
    const issuerOrigin = strictHttpsUrl(metadata.issuer, { endpoint: canonicalEndpoint }).origin;
    const endpointUrl = strictHttpsUrl(metadata.revocationEndpoint, { issuerOrigin, endpoint: canonicalEndpoint }).href;
    const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
    const form = new URLSearchParams({ token, client_id: clientId });
    if (clientSecret) form.set("client_secret", clientSecret);
    const response = await fetchImpl(endpointUrl, { method: "POST", headers, body: form.toString(), redirect: "error" });
    if (!response.ok) return { attempted: true, state: "remote_revocation_failed" };
    return { attempted: true, state: "remote_revocation_confirmed" };
  }

  return Object.freeze({ discover, registerClient, authorizationUrl, exchangeCode, refresh, revoke });
}

export function createOpusClipPkce({ randomBytes = crypto.randomBytes } = {}) {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return Object.freeze({ verifier, challenge, method: "S256" });
}

function stateHash(state) {
  return crypto.createHash("sha256").update(state).digest("base64url");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createOpusClipOAuthStateManager({
  secret,
  clock = () => Date.now(),
  randomBytes = crypto.randomBytes,
  protectVerifier = value => value,
  unprotectVerifier = value => value
} = {}) {
  if (String(secret || "").length < 16) throw new TypeError("A server-only OAuth state secret is required");

  function issueRecord({ actorId, workspaceId, verifier, metadata, state = "" } = {}) {
    if (!actorId || !workspaceId || !verifier || !metadata?.issuer) {
      throw oauthError("oauth_state_invalid", "OpusClip OAuth state could not be issued.");
    }
    const now = clock();
    const opaque = state ? String(state) : `state-${randomBytes(24).toString("base64url")}`;
    if (!/^state-[A-Za-z0-9_-]{16,200}$/.test(opaque) || opaque.includes(String(verifier))) {
      throw oauthError("oauth_state_invalid", "OpusClip OAuth state could not be issued.");
    }
    const record = {
      provider: "opusclip",
      stateHash: stateHash(opaque),
      actorId: String(actorId),
      workspaceId: String(workspaceId),
      issuedAt: now,
      expiresAt: now + stateLifetimeMs,
      protectedVerifier: protectVerifier(verifier),
      metadata: {
        resource: metadata.resource,
        issuer: metadata.issuer,
        authorizationEndpoint: metadata.authorizationEndpoint,
        tokenEndpoint: metadata.tokenEndpoint,
        registrationEndpoint: metadata.registrationEndpoint || null,
        revocationEndpoint: metadata.revocationEndpoint || null,
        scopesSupported: [...(metadata.scopesSupported || [])],
        tokenEndpointAuthMethods: [...(metadata.tokenEndpointAuthMethods || [])],
        redirectUri: metadata.redirectUri || null
      }
    };
    return Object.freeze({ state: opaque, record: Object.freeze(record) });
  }

  function verify(state, { actorId, workspaceId } = {}) {
    if (!actorId || !workspaceId || !/^state-[A-Za-z0-9_-]{16,200}$/.test(String(state || ""))) {
      throw oauthError("oauth_state_rejected", "OpusClip OAuth state was rejected.", 400);
    }
    return Object.freeze({ stateHash: stateHash(state) });
  }

  function consumeRecord(record, { state, actorId, workspaceId } = {}) {
    const verified = verify(state, { actorId, workspaceId });
    if (!record || record.provider !== "opusclip" || !safeEqual(record.stateHash, verified.stateHash)) {
      throw oauthError("oauth_state_replayed", "OpusClip OAuth state was already used or is unknown.", 409);
    }
    if (String(record.actorId) !== String(actorId) || String(record.workspaceId) !== String(workspaceId)) {
      throw oauthError("oauth_state_owner_mismatch", "OpusClip OAuth state belongs to a different workspace.", 403);
    }
    if (Number(record.expiresAt || 0) <= clock()) {
      throw oauthError("oauth_state_expired", "OpusClip OAuth state expired.", 400);
    }
    return Object.freeze({
      actorId: record.actorId,
      workspaceId: record.workspaceId,
      verifier: unprotectVerifier(record.protectedVerifier),
      metadata: Object.freeze({ ...record.metadata })
    });
  }

  function issue(ledger, input = {}) {
    if (!Array.isArray(ledger)) throw oauthError("oauth_state_invalid", "OpusClip OAuth state could not be issued.");
    const issued = issueRecord(input);
    const now = clock();
    for (let index = ledger.length - 1; index >= 0; index -= 1) {
      if (ledger[index]?.provider === "opusclip" && Number(ledger[index].expiresAt || 0) < now) ledger.splice(index, 1);
    }
    ledger.push(issued.record);
    return issued.state;
  }

  function consume(ledger, input = {}) {
    if (!Array.isArray(ledger)) throw oauthError("oauth_state_rejected", "OpusClip OAuth state was rejected.", 400);
    const verified = verify(input.state, input);
    const index = ledger.findIndex(item => item?.provider === "opusclip" && safeEqual(item.stateHash, verified.stateHash));
    if (index < 0) throw oauthError("oauth_state_replayed", "OpusClip OAuth state was already used or is unknown.", 409);
    const record = ledger[index];
    if (String(record.actorId) !== String(input.actorId) || String(record.workspaceId) !== String(input.workspaceId)) {
      throw oauthError("oauth_state_owner_mismatch", "OpusClip OAuth state belongs to a different workspace.", 403);
    }
    if (Number(record.expiresAt || 0) <= clock()) {
      ledger.splice(index, 1);
      throw oauthError("oauth_state_expired", "OpusClip OAuth state expired.", 400);
    }
    const consumed = consumeRecord(record, input);
    ledger.splice(index, 1);
    return consumed;
  }

  return Object.freeze({ issue, issueRecord, verify, consume, consumeRecord });
}

export function sanitizeOpusClipOAuthError(error) {
  const known = error instanceof OpusClipOAuthError;
  return Object.freeze({
    ok: false,
    code: known ? error.code : "opusclip_oauth_unavailable",
    error: known ? error.message : "OpusClip OAuth is temporarily unavailable.",
    status: known ? error.status : 503
  });
}
