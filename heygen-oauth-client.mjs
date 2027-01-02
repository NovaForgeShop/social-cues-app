import crypto from "node:crypto";
import {
  HEYGEN_OAUTH_AUTHORIZE_URL,
  HEYGEN_OAUTH_CALLBACK,
  HEYGEN_OAUTH_ISSUER,
  HEYGEN_OAUTH_REFRESH_URL,
  HEYGEN_OAUTH_REVOKE_URL,
  HEYGEN_OAUTH_TOKEN_URL,
  heyGenRestOAuthMetadata
} from "./heygen-integration.mjs";

const tokenMaxBytes = 64 * 1024;
const stateLifetimeMs = 10 * 60 * 1000;

export class HeyGenOAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "HeyGenOAuthError";
    this.code = code;
    this.status = status;
  }
}

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function oauthError(code, message, status = 400) {
  return new HeyGenOAuthError(code, message, status);
}

function approvedHeyGenCallback(value = HEYGEN_OAUTH_CALLBACK) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw oauthError("oauth_callback_invalid", "The HeyGen OAuth callback must use the approved Social Cues URL.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/api/oauth/heygen/callback") {
    throw oauthError("oauth_callback_invalid", "The HeyGen OAuth callback must use the approved Social Cues URL.");
  }
  return `${url.origin}${url.pathname}`;
}

function boundedHeyGenExpiresIn(value) {
  const seconds = Number(value);
  const maxSeconds = 30 * 24 * 60 * 60;
  if (!Number.isFinite(seconds) || seconds < 60 || seconds > maxSeconds) return null;
  return Math.round(seconds);
}

function persistedMetadata(metadata = heyGenRestOAuthMetadata()) {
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

async function boundedJson(response, maxBytes, code) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw oauthError(code, "HeyGen returned an oversized OAuth response.", 502);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxBytes) throw oauthError(code, "HeyGen returned an oversized OAuth response.", 502);
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid object");
    return parsed;
  } catch {
    throw oauthError(code, "HeyGen returned an invalid OAuth response.", 502);
  }
}

export function createHeyGenOAuthClient({
  fetchImpl = globalThis.fetch,
  callbackUrl = HEYGEN_OAUTH_CALLBACK
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  const canonicalCallback = approvedHeyGenCallback(callbackUrl);

  async function discover() {
    return heyGenRestOAuthMetadata();
  }

  function authorizationUrl(metadata, { clientId, state, codeChallenge, scopes = [], redirectUri = "" } = {}) {
    if (!cleanText(clientId, 500) || !cleanText(state, 4000) || !/^[A-Za-z0-9_-]{43,128}$/.test(String(codeChallenge || ""))) {
      throw oauthError("oauth_start_invalid", "HeyGen OAuth could not start with incomplete PKCE state.");
    }
    const endpointUrl = new URL(metadata?.authorizationEndpoint || HEYGEN_OAUTH_AUTHORIZE_URL);
    if (endpointUrl.href !== HEYGEN_OAUTH_AUTHORIZE_URL && `${endpointUrl.origin}${endpointUrl.pathname}` !== HEYGEN_OAUTH_AUTHORIZE_URL) {
      throw oauthError("oauth_endpoint_invalid", "HeyGen OAuth must use the approved authorize endpoint.", 502);
    }
    const redirect = approvedHeyGenCallback(redirectUri || metadata?.redirectUri || canonicalCallback);
    endpointUrl.search = "";
    endpointUrl.searchParams.set("response_type", "code");
    endpointUrl.searchParams.set("client_id", cleanText(clientId, 500));
    endpointUrl.searchParams.set("redirect_uri", redirect);
    endpointUrl.searchParams.set("state", state);
    endpointUrl.searchParams.set("code_challenge", codeChallenge);
    endpointUrl.searchParams.set("code_challenge_method", "S256");
    const requestedScopes = (Array.isArray(scopes) ? scopes : []).map(value => cleanText(value, 120)).filter(Boolean);
    if (requestedScopes.length) endpointUrl.searchParams.set("scope", requestedScopes.join(" "));
    return endpointUrl.href;
  }

  async function tokenRequest(endpoint, form) {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: form.toString(),
      redirect: "error"
    });
    const payload = await boundedJson(response, tokenMaxBytes, "oauth_token_response_invalid");
    if (!response.ok) throw oauthError("oauth_token_exchange_failed", "HeyGen OAuth did not accept the authorization grant.", 502);
    const accessToken = cleanText(payload.access_token, 8192);
    if (!accessToken) throw oauthError("oauth_token_missing", "HeyGen OAuth did not return an access token.", 502);
    const expiresIn = boundedHeyGenExpiresIn(payload.expires_in);
    if (!expiresIn) throw oauthError("oauth_token_expiry_invalid", "HeyGen OAuth returned an unusable expiry.", 502);
    return {
      accessToken,
      refreshToken: cleanText(payload.refresh_token, 8192),
      tokenType: cleanText(payload.token_type || "Bearer", 40),
      expiresIn,
      scope: cleanText(payload.scope, 4000)
    };
  }

  async function exchangeCode(metadata, { code, verifier, clientId } = {}) {
    if (!cleanText(code, 8192) || !/^[A-Za-z0-9._~-]{43,128}$/.test(String(verifier || ""))) {
      throw oauthError("oauth_callback_invalid", "HeyGen OAuth returned an incomplete authorization grant.");
    }
    const redirect = approvedHeyGenCallback(metadata?.redirectUri || canonicalCallback);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      client_id: cleanText(clientId, 500)
    });
    return tokenRequest(HEYGEN_OAUTH_TOKEN_URL, form);
  }

  async function refresh(_metadata, { refreshToken, clientId } = {}) {
    if (!cleanText(refreshToken, 8192)) throw oauthError("oauth_refresh_missing", "Reconnect HeyGen to renew access.", 409);
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: cleanText(clientId, 500)
    });
    return tokenRequest(HEYGEN_OAUTH_REFRESH_URL, form);
  }

  async function revoke(_metadata, { token, clientId } = {}) {
    if (!cleanText(token, 8192) || !cleanText(clientId, 500)) {
      return { attempted: false, state: "remote_revocation_unavailable" };
    }
    const form = new URLSearchParams({ token, client_id: clientId });
    const response = await fetchImpl(HEYGEN_OAUTH_REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
      redirect: "error"
    });
    if (!response.ok) return { attempted: true, state: "remote_revocation_failed" };
    return { attempted: true, state: "remote_revocation_confirmed" };
  }

  return Object.freeze({ discover, authorizationUrl, exchangeCode, refresh, revoke, persistedMetadata });
}

export function createHeyGenPkce({ randomBytes = crypto.randomBytes } = {}) {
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

export function createHeyGenOAuthStateManager({
  secret,
  clock = () => Date.now(),
  randomBytes = crypto.randomBytes,
  protectVerifier = value => value,
  unprotectVerifier = value => value
} = {}) {
  if (String(secret || "").length < 16) throw new TypeError("A server-only OAuth state secret is required");

  function issueRecord({ actorId, workspaceId, verifier, metadata, state = "" } = {}) {
    if (!actorId || !workspaceId || !verifier || !metadata?.issuer) {
      throw oauthError("oauth_state_invalid", "HeyGen OAuth state could not be issued.");
    }
    const now = clock();
    const opaque = state ? String(state) : `state-${randomBytes(24).toString("base64url")}`;
    if (!/^state-[A-Za-z0-9_-]{16,200}$/.test(opaque) || opaque.includes(String(verifier))) {
      throw oauthError("oauth_state_invalid", "HeyGen OAuth state could not be issued.");
    }
    const record = {
      provider: "heygen",
      stateHash: stateHash(opaque),
      actorId: String(actorId),
      workspaceId: String(workspaceId),
      issuedAt: now,
      expiresAt: now + stateLifetimeMs,
      protectedVerifier: protectVerifier(verifier),
      metadata: {
        ...persistedMetadata(metadata),
        redirectUri: metadata.redirectUri || null
      }
    };
    return Object.freeze({ state: opaque, record: Object.freeze(record) });
  }

  function verify(state, { actorId, workspaceId } = {}) {
    if (!actorId || !workspaceId || !/^state-[A-Za-z0-9_-]{16,200}$/.test(String(state || ""))) {
      throw oauthError("oauth_state_rejected", "HeyGen OAuth state was rejected.", 400);
    }
    return Object.freeze({ stateHash: stateHash(state) });
  }

  function consumeRecord(record, { state, actorId, workspaceId } = {}) {
    const verified = verify(state, { actorId, workspaceId });
    if (!record || record.provider !== "heygen" || !safeEqual(record.stateHash, verified.stateHash)) {
      throw oauthError("oauth_state_replayed", "HeyGen OAuth state was already used or is unknown.", 409);
    }
    if (String(record.actorId) !== String(actorId) || String(record.workspaceId) !== String(workspaceId)) {
      throw oauthError("oauth_state_owner_mismatch", "HeyGen OAuth state belongs to a different workspace.", 403);
    }
    if (Number(record.expiresAt || 0) <= clock()) {
      throw oauthError("oauth_state_expired", "HeyGen OAuth state expired.", 400);
    }
    return Object.freeze({
      actorId: record.actorId,
      workspaceId: record.workspaceId,
      verifier: unprotectVerifier(record.protectedVerifier),
      metadata: Object.freeze({ ...record.metadata })
    });
  }

  function issue(ledger, input = {}) {
    if (!Array.isArray(ledger)) throw oauthError("oauth_state_invalid", "HeyGen OAuth state could not be issued.");
    const issued = issueRecord(input);
    const now = clock();
    for (let index = ledger.length - 1; index >= 0; index -= 1) {
      if (ledger[index]?.provider === "heygen" && Number(ledger[index].expiresAt || 0) < now) ledger.splice(index, 1);
    }
    ledger.push(issued.record);
    return issued.state;
  }

  function consume(ledger, input = {}) {
    if (!Array.isArray(ledger)) throw oauthError("oauth_state_rejected", "HeyGen OAuth state was rejected.", 400);
    const verified = verify(input.state, input);
    const index = ledger.findIndex(item => item?.provider === "heygen" && safeEqual(item.stateHash, verified.stateHash));
    if (index < 0) throw oauthError("oauth_state_replayed", "HeyGen OAuth state was already used or is unknown.", 409);
    const record = ledger[index];
    if (String(record.actorId) !== String(input.actorId) || String(record.workspaceId) !== String(input.workspaceId)) {
      throw oauthError("oauth_state_owner_mismatch", "HeyGen OAuth state belongs to a different workspace.", 403);
    }
    if (Number(record.expiresAt || 0) <= clock()) {
      ledger.splice(index, 1);
      throw oauthError("oauth_state_expired", "HeyGen OAuth state expired.", 400);
    }
    const consumed = consumeRecord(record, input);
    ledger.splice(index, 1);
    return consumed;
  }

  return Object.freeze({ issue, issueRecord, verify, consume, consumeRecord });
}

export function sanitizeHeyGenOAuthError(error) {
  const known = error instanceof HeyGenOAuthError;
  return Object.freeze({
    ok: false,
    code: known ? error.code : "heygen_oauth_unavailable",
    error: known ? error.message : "HeyGen OAuth is temporarily unavailable.",
    status: known ? error.status : 503
  });
}

export { HEYGEN_OAUTH_ISSUER };
