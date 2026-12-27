import crypto from "node:crypto";
import {
  assertSafePublicHttpsUrl,
  normalizeSafeHttpsOrigin,
  OAuthUrlSafetyError
} from "./oauth-url-safety.mjs";

export const BLUESKY_DEFAULT_PDS = "https://bsky.social";
export const BLUESKY_SCOPE = "atproto transition:generic";
export const BLUESKY_CLIENT_NAME = "Social Cues";

const metadataMaxBytes = 64 * 1024;
const tokenMaxBytes = 64 * 1024;
const profileMaxBytes = 64 * 1024;

export class BlueskyOAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "BlueskyOAuthError";
    this.code = code;
    this.status = status;
  }
}

function oauthError(code, message, status = 400) {
  return new BlueskyOAuthError(code, message, status);
}

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function base64urlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function blueskyClientMetadata(origin) {
  const publicOrigin = String(origin || "").replace(/\/$/, "");
  return {
    client_id: `${publicOrigin}/api/oauth/bluesky/client-metadata.json`,
    client_name: BLUESKY_CLIENT_NAME,
    client_uri: publicOrigin,
    redirect_uris: [`${publicOrigin}/api/oauth/bluesky/callback`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: BLUESKY_SCOPE,
    token_endpoint_auth_method: "none",
    dpop_bound_access_tokens: true,
    application_type: "web"
  };
}

export function generateBlueskyDpopKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateJwk: privateKey.export({ format: "jwk" }),
    publicJwk: publicKey.export({ format: "jwk" })
  };
}

export function createBlueskyPkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256" };
}

export function createBlueskyState() {
  return `bsky-${crypto.randomBytes(24).toString("base64url")}`;
}

function signEs256Jwt(privateJwk, header, payload) {
  const key = crypto.createPrivateKey({ key: privateJwk, format: "jwk" });
  const signingInput = `${base64urlJson(header)}.${base64urlJson(payload)}`;
  const signature = crypto.sign("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}

export function createBlueskyDpopProof({
  privateJwk,
  method,
  url,
  nonce = "",
  accessToken = ""
} = {}) {
  if (!privateJwk?.d || !privateJwk?.x || !privateJwk?.y) {
    throw oauthError("dpop_key_missing", "A Bluesky DPoP private key is required.");
  }
  const htu = String(url || "").split("#")[0].split("?")[0];
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: { kty: "EC", crv: "P-256", x: privateJwk.x, y: privateJwk.y }
  };
  const payload = {
    jti: crypto.randomBytes(16).toString("hex"),
    htm: String(method || "GET").toUpperCase(),
    htu,
    iat: Math.floor(Date.now() / 1000)
  };
  if (nonce) payload.nonce = nonce;
  if (accessToken) payload.ath = crypto.createHash("sha256").update(accessToken).digest("base64url");
  return signEs256Jwt(privateJwk, header, payload);
}

async function boundedJson(response, maxBytes, code) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw oauthError(code, "Bluesky returned an oversized response.", 502);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxBytes) throw oauthError(code, "Bluesky returned an oversized response.", 502);
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") throw new Error("invalid");
    return parsed;
  } catch {
    throw oauthError(code, "Bluesky returned an invalid JSON response.", 502);
  }
}

async function safeFetch(fetchImpl, url, init = {}) {
  await assertSafePublicHttpsUrl(url);
  return fetchImpl(url, { ...init, redirect: "error" });
}

function pdsFromDidDocument(document = {}) {
  const services = Array.isArray(document.service) ? document.service : [];
  const pds = services.find(item => String(item?.id || "").endsWith("#atproto_pds") || item?.type === "AtprotoPersonalDataServer");
  return cleanText(pds?.serviceEndpoint || "", 300);
}

export async function resolveBlueskyIdentity({
  handleOrDid = "",
  pdsUrl = "",
  fetchImpl = globalThis.fetch
} = {}) {
  const requested = cleanText(handleOrDid, 300).replace(/^@/, "");
  let pds = BLUESKY_DEFAULT_PDS;
  if (pdsUrl) pds = await normalizeSafeHttpsOrigin(pdsUrl);
  else if (/^https?:\/\//i.test(requested) || (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(requested) && requested.includes(".") && !requested.includes("did:"))) {
    // Bare hostnames that are not handles with a dot-tld still default unless they look like a PDS URL.
  }

  if (/^https?:\/\//i.test(requested)) {
    pds = await normalizeSafeHttpsOrigin(requested);
    return { did: "", handle: "", pdsUrl: pds, loginHint: "" };
  }

  if (!requested) {
    await assertSafePublicHttpsUrl(pds);
    return { did: "", handle: "", pdsUrl: pds, loginHint: "" };
  }

  if (requested.startsWith("did:")) {
    const did = requested;
    let document;
    if (did.startsWith("did:plc:")) {
      const response = await safeFetch(fetchImpl, `https://plc.directory/${encodeURIComponent(did)}`, {
        method: "GET",
        headers: { Accept: "application/json" }
      });
      if (!response.ok) throw oauthError("bluesky_did_unresolved", "The Bluesky DID could not be resolved.", 502);
      document = await boundedJson(response, metadataMaxBytes, "bluesky_did_invalid");
    } else if (did.startsWith("did:web:")) {
      const host = did.slice("did:web:".length).split(":")[0];
      const origin = await normalizeSafeHttpsOrigin(host);
      const response = await safeFetch(fetchImpl, `${origin}/.well-known/did.json`, {
        method: "GET",
        headers: { Accept: "application/json" }
      });
      if (!response.ok) throw oauthError("bluesky_did_unresolved", "The Bluesky DID could not be resolved.", 502);
      document = await boundedJson(response, metadataMaxBytes, "bluesky_did_invalid");
    } else {
      throw oauthError("bluesky_did_unsupported", "That Bluesky DID method is not supported.");
    }
    const discovered = pdsFromDidDocument(document) || pds;
    pds = await normalizeSafeHttpsOrigin(discovered);
    return { did, handle: "", pdsUrl: pds, loginHint: did };
  }

  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/i.test(requested) || !requested.includes(".")) {
    throw oauthError("bluesky_handle_invalid", "Enter a Bluesky handle such as name.bsky.social, or leave it blank.");
  }

  const resolver = pdsUrl ? pds : BLUESKY_DEFAULT_PDS;
  await assertSafePublicHttpsUrl(resolver);
  const resolveUrl = `${resolver.replace(/\/$/, "")}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(requested)}`;
  const resolved = await safeFetch(fetchImpl, resolveUrl, {
    method: "GET",
    headers: { Accept: "application/json" }
  });
  if (!resolved.ok) throw oauthError("bluesky_handle_unresolved", "That Bluesky handle could not be resolved.", 502);
  const body = await boundedJson(resolved, metadataMaxBytes, "bluesky_handle_invalid");
  const did = cleanText(body.did || "", 300);
  if (!did.startsWith("did:")) throw oauthError("bluesky_handle_unresolved", "That Bluesky handle did not return a DID.", 502);
  const identity = await resolveBlueskyIdentity({ handleOrDid: did, pdsUrl: pdsUrl || "", fetchImpl });
  return { ...identity, handle: requested, loginHint: requested };
}

async function fetchMetadata(fetchImpl, url) {
  const response = await safeFetch(fetchImpl, url, {
    method: "GET",
    headers: { Accept: "application/json" }
  });
  if (!response.ok) throw oauthError("bluesky_discovery_failed", "Bluesky OAuth discovery is unavailable.", 503);
  return boundedJson(response, metadataMaxBytes, "bluesky_metadata_invalid");
}

export async function discoverBlueskyAuthorizationServer({
  pdsUrl = BLUESKY_DEFAULT_PDS,
  fetchImpl = globalThis.fetch
} = {}) {
  const pds = await normalizeSafeHttpsOrigin(pdsUrl || BLUESKY_DEFAULT_PDS);
  const resource = await fetchMetadata(fetchImpl, `${pds}/.well-known/oauth-protected-resource`);
  const issuers = Array.isArray(resource.authorization_servers) ? resource.authorization_servers : [];
  if (!issuers.length) throw oauthError("bluesky_issuer_missing", "Bluesky did not advertise an authorization server.", 502);
  const issuer = await normalizeSafeHttpsOrigin(issuers[0]);
  const metadata = await fetchMetadata(fetchImpl, `${issuer}/.well-known/oauth-authorization-server`);
  const metadataIssuer = await normalizeSafeHttpsOrigin(metadata.issuer || issuer);
  if (metadataIssuer !== issuer) throw oauthError("bluesky_issuer_mismatch", "Bluesky issuer metadata did not match discovery.", 502);
  const authorizationEndpoint = (await assertSafePublicHttpsUrl(metadata.authorization_endpoint)).href;
  const tokenEndpoint = (await assertSafePublicHttpsUrl(metadata.token_endpoint)).href;
  const parEndpoint = metadata.pushed_authorization_request_endpoint
    ? (await assertSafePublicHttpsUrl(metadata.pushed_authorization_request_endpoint)).href
    : "";
  if (new URL(authorizationEndpoint).origin !== issuer || new URL(tokenEndpoint).origin !== issuer) {
    throw oauthError("bluesky_endpoint_origin_mismatch", "Bluesky OAuth endpoints crossed an unapproved issuer boundary.", 502);
  }
  if (parEndpoint && new URL(parEndpoint).origin !== issuer) {
    throw oauthError("bluesky_endpoint_origin_mismatch", "Bluesky PAR endpoint crossed an unapproved issuer boundary.", 502);
  }
  return {
    pdsUrl: pds,
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    parEndpoint,
    resource: cleanText(resource.resource || pds, 300)
  };
}

async function dpopRequest(fetchImpl, {
  url,
  method = "POST",
  privateJwk,
  accessToken = "",
  nonce = "",
  headers = {},
  body = undefined
}) {
  const proof = createBlueskyDpopProof({ privateJwk, method, url, nonce, accessToken });
  const response = await safeFetch(fetchImpl, url, {
    method,
    headers: {
      ...headers,
      DPoP: proof
    },
    body
  });
  const nextNonce = response.headers?.get?.("dpop-nonce") || response.headers?.get?.("DPoP-Nonce") || "";
  return { response, nonce: nextNonce };
}

async function dpopRequestWithNonceRetry(fetchImpl, options) {
  let nonce = options.nonce || "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await dpopRequest(fetchImpl, { ...options, nonce });
    if (result.response.status !== 400) return result;
    const cloned = result.response.clone();
    let payload = {};
    try {
      payload = await cloned.json();
    } catch {
      payload = {};
    }
    if (payload?.error === "use_dpop_nonce" && result.nonce) {
      nonce = result.nonce;
      continue;
    }
    return result;
  }
  return dpopRequest(fetchImpl, { ...options, nonce });
}

export async function pushBlueskyAuthorizationRequest({
  discovery,
  clientId,
  redirectUri,
  state,
  codeChallenge,
  privateJwk,
  loginHint = "",
  fetchImpl = globalThis.fetch
} = {}) {
  if (!discovery?.parEndpoint) throw oauthError("bluesky_par_missing", "Bluesky did not advertise a pushed authorization request endpoint.", 502);
  const body = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: BLUESKY_SCOPE,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256"
  });
  if (loginHint) body.set("login_hint", loginHint);
  const { response } = await dpopRequestWithNonceRetry(fetchImpl, {
    url: discovery.parEndpoint,
    method: "POST",
    privateJwk,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });
  const payload = await boundedJson(response, metadataMaxBytes, "bluesky_par_invalid");
  if (!response.ok || !payload.request_uri) {
    throw oauthError("bluesky_par_failed", payload.error_description || payload.error || "Bluesky rejected the pushed authorization request.", 502);
  }
  const authorizationUrl = new URL(discovery.authorizationEndpoint);
  authorizationUrl.searchParams.set("client_id", clientId);
  authorizationUrl.searchParams.set("request_uri", payload.request_uri);
  return {
    requestUri: payload.request_uri,
    authorizationUrl: authorizationUrl.href,
    expiresIn: Number(payload.expires_in || 0) || null
  };
}

export async function exchangeBlueskyAuthorizationCode({
  tokenEndpoint,
  clientId,
  redirectUri,
  code,
  codeVerifier,
  privateJwk,
  fetchImpl = globalThis.fetch
} = {}) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: codeVerifier
  });
  const { response } = await dpopRequestWithNonceRetry(fetchImpl, {
    url: tokenEndpoint,
    method: "POST",
    privateJwk,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });
  const payload = await boundedJson(response, tokenMaxBytes, "bluesky_token_invalid");
  if (!response.ok || !payload.access_token) {
    throw oauthError("bluesky_token_failed", payload.error_description || payload.error || "Bluesky token exchange failed.", 502);
  }
  return payload;
}

export async function refreshBlueskyAccessToken({
  tokenEndpoint,
  clientId,
  refreshToken,
  privateJwk,
  fetchImpl = globalThis.fetch
} = {}) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId
  });
  const { response } = await dpopRequestWithNonceRetry(fetchImpl, {
    url: tokenEndpoint,
    method: "POST",
    privateJwk,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });
  const payload = await boundedJson(response, tokenMaxBytes, "bluesky_refresh_invalid");
  if (!response.ok || !payload.access_token) {
    throw oauthError("bluesky_refresh_failed", payload.error_description || payload.error || "Bluesky token refresh failed.", 502);
  }
  return payload;
}

export async function listBlueskyNotifications({
  pdsUrl,
  accessToken,
  privateJwk,
  limit = 50,
  fetchImpl = globalThis.fetch
} = {}) {
  const pds = await normalizeSafeHttpsOrigin(pdsUrl);
  const capped = Math.max(1, Math.min(Number(limit) || 50, 100));
  const url = `${pds}/xrpc/app.bsky.notification.listNotifications?limit=${capped}`;
  const { response } = await dpopRequestWithNonceRetry(fetchImpl, {
    url,
    method: "GET",
    privateJwk,
    accessToken,
    headers: {
      Accept: "application/json",
      Authorization: `DPoP ${accessToken}`
    }
  });
  const payload = await boundedJson(response, 256 * 1024, "bluesky_notifications_invalid");
  if (!response.ok) {
    throw oauthError("bluesky_notifications_failed", payload.message || payload.error || "Bluesky notifications could not be read.", 502);
  }
  return payload;
}

export async function fetchBlueskyProfile({
  pdsUrl,
  did,
  accessToken,
  privateJwk,
  fetchImpl = globalThis.fetch
} = {}) {
  const pds = await normalizeSafeHttpsOrigin(pdsUrl);
  const url = `${pds}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`;
  const { response } = await dpopRequestWithNonceRetry(fetchImpl, {
    url,
    method: "GET",
    privateJwk,
    accessToken,
    headers: {
      Accept: "application/json",
      Authorization: `DPoP ${accessToken}`
    }
  });
  const payload = await boundedJson(response, profileMaxBytes, "bluesky_profile_invalid");
  if (!response.ok || !payload.did) {
    throw oauthError("bluesky_profile_failed", payload.message || payload.error || "Bluesky profile lookup failed.", 502);
  }
  return payload;
}

function linkFacets(text) {
  const facets = [];
  const pattern = /https?:\/\/[^\s]+/g;
  let match;
  while ((match = pattern.exec(text))) {
    const uri = match[0].replace(/[),.]+$/, "");
    const start = Buffer.byteLength(text.slice(0, match.index), "utf8");
    const end = start + Buffer.byteLength(uri, "utf8");
    facets.push({
      index: { byteStart: start, byteEnd: end },
      features: [{ $type: "app.bsky.richtext.facet#link", uri }]
    });
  }
  return facets;
}

export async function createBlueskyReply({
  pdsUrl,
  did,
  accessToken,
  privateJwk,
  text,
  root,
  parent,
  fetchImpl = globalThis.fetch
} = {}) {
  const pds = await normalizeSafeHttpsOrigin(pdsUrl);
  const rootRef = root && typeof root === "object" ? root : {};
  const parentRef = parent && typeof parent === "object" ? parent : rootRef;
  if (!rootRef.uri || !rootRef.cid || !parentRef.uri || !parentRef.cid) {
    throw oauthError("bluesky_reply_invalid", "Bluesky replies require root and parent uri/cid values.");
  }
  const record = {
    $type: "app.bsky.feed.post",
    text: String(text || ""),
    createdAt: new Date().toISOString(),
    reply: {
      root: { uri: String(rootRef.uri), cid: String(rootRef.cid) },
      parent: { uri: String(parentRef.uri), cid: String(parentRef.cid) }
    }
  };
  const facets = linkFacets(record.text);
  if (facets.length) record.facets = facets;
  const url = `${pds}/xrpc/com.atproto.repo.createRecord`;
  const { response } = await dpopRequestWithNonceRetry(fetchImpl, {
    url,
    method: "POST",
    privateJwk,
    accessToken,
    headers: {
      Accept: "application/json",
      Authorization: `DPoP ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      repo: did,
      collection: "app.bsky.feed.post",
      record
    })
  });
  const payload = await boundedJson(response, tokenMaxBytes, "bluesky_reply_invalid");
  if (!response.ok || !payload.uri) {
    throw oauthError("bluesky_reply_failed", payload.message || payload.error || "Bluesky did not accept the reply.", 502);
  }
  return payload;
}

export async function createBlueskyPost({
  pdsUrl,
  did,
  accessToken,
  privateJwk,
  text,
  fetchImpl = globalThis.fetch
} = {}) {
  const pds = await normalizeSafeHttpsOrigin(pdsUrl);
  const record = {
    $type: "app.bsky.feed.post",
    text: String(text || ""),
    createdAt: new Date().toISOString()
  };
  const facets = linkFacets(record.text);
  if (facets.length) record.facets = facets;
  const url = `${pds}/xrpc/com.atproto.repo.createRecord`;
  const { response } = await dpopRequestWithNonceRetry(fetchImpl, {
    url,
    method: "POST",
    privateJwk,
    accessToken,
    headers: {
      Accept: "application/json",
      Authorization: `DPoP ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      repo: did,
      collection: "app.bsky.feed.post",
      record
    })
  });
  const payload = await boundedJson(response, tokenMaxBytes, "bluesky_post_invalid");
  if (!response.ok || !payload.uri) {
    throw oauthError("bluesky_post_failed", payload.message || payload.error || "Bluesky did not accept the post.", 502);
  }
  return payload;
}

export function sanitizeBlueskyOAuthError(error) {
  if (error instanceof BlueskyOAuthError || error instanceof OAuthUrlSafetyError) {
    return { ok: false, code: error.code, error: error.message, status: error.status || 400 };
  }
  return { ok: false, code: "bluesky_unavailable", error: "Bluesky is temporarily unavailable.", status: 503 };
}

export function blueskyTokenExpiry(expiresIn) {
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds < 30) return new Date(Date.now() + 5 * 60 * 1000).toISOString();
  return new Date(Date.now() + Math.min(seconds, 24 * 60 * 60) * 1000).toISOString();
}
