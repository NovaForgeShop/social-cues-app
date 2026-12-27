import crypto from "node:crypto";
import {
  assertSafePublicHttpsUrl,
  normalizeSafeHttpsOrigin,
  OAuthUrlSafetyError
} from "./oauth-url-safety.mjs";

export const MASTODON_DEFAULT_INSTANCE = "https://mastodon.social";
export const MASTODON_SCOPES = "read write:statuses";
export const MASTODON_CLIENT_NAME = "Social Cues";

const jsonMaxBytes = 64 * 1024;

export class MastodonOAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "MastodonOAuthError";
    this.code = code;
    this.status = status;
  }
}

function oauthError(code, message, status = 400) {
  return new MastodonOAuthError(code, message, status);
}

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

export async function normalizeMastodonInstance(value = "") {
  const raw = cleanText(value, 300) || "mastodon.social";
  return normalizeSafeHttpsOrigin(raw, { defaultOrigin: MASTODON_DEFAULT_INSTANCE });
}

export function createMastodonPkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256" };
}

async function boundedJson(response, maxBytes, code) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw oauthError(code, "Mastodon returned an oversized response.", 502);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxBytes) throw oauthError(code, "Mastodon returned an oversized response.", 502);
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") throw new Error("invalid");
    return parsed;
  } catch {
    throw oauthError(code, "Mastodon returned an invalid JSON response.", 502);
  }
}

async function safeFetch(fetchImpl, url, init = {}) {
  await assertSafePublicHttpsUrl(url);
  return fetchImpl(url, { ...init, redirect: "error" });
}

export async function registerMastodonApp({
  instanceOrigin,
  redirectUri,
  website,
  fetchImpl = globalThis.fetch
} = {}) {
  const origin = await normalizeMastodonInstance(instanceOrigin);
  const response = await safeFetch(fetchImpl, `${origin}/api/v1/apps`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      client_name: MASTODON_CLIENT_NAME,
      redirect_uris: redirectUri,
      scopes: MASTODON_SCOPES,
      website
    })
  });
  const payload = await boundedJson(response, jsonMaxBytes, "mastodon_registration_invalid");
  if (!response.ok || !payload.client_id || !payload.client_secret) {
    throw oauthError("mastodon_registration_failed", payload.error || "Mastodon app registration failed.", 502);
  }
  return {
    instanceOrigin: origin,
    clientId: String(payload.client_id),
    clientSecret: String(payload.client_secret),
    redirectUri,
    vapidKey: payload.vapid_key || ""
  };
}

export function mastodonAuthorizationUrl({
  instanceOrigin,
  clientId,
  redirectUri,
  state,
  codeChallenge
} = {}) {
  const url = new URL("/oauth/authorize", instanceOrigin);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", MASTODON_SCOPES);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.href;
}

export async function exchangeMastodonAuthorizationCode({
  instanceOrigin,
  clientId,
  clientSecret,
  redirectUri,
  code,
  codeVerifier,
  fetchImpl = globalThis.fetch
} = {}) {
  const origin = await normalizeMastodonInstance(instanceOrigin);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    client_secret: clientSecret,
    code_verifier: codeVerifier
  });
  const response = await safeFetch(fetchImpl, `${origin}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });
  const payload = await boundedJson(response, jsonMaxBytes, "mastodon_token_invalid");
  if (!response.ok || !payload.access_token) {
    throw oauthError("mastodon_token_failed", payload.error_description || payload.error || "Mastodon token exchange failed.", 502);
  }
  return payload;
}

export async function verifyMastodonCredentials({
  instanceOrigin,
  accessToken,
  fetchImpl = globalThis.fetch
} = {}) {
  const origin = await normalizeMastodonInstance(instanceOrigin);
  const response = await safeFetch(fetchImpl, `${origin}/api/v1/accounts/verify_credentials`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`
    }
  });
  const payload = await boundedJson(response, jsonMaxBytes, "mastodon_profile_invalid");
  if (!response.ok || !payload.id) {
    throw oauthError("mastodon_profile_failed", payload.error || "Mastodon account verification failed.", 502);
  }
  return payload;
}

export function stripMastodonHtml(value = "") {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export async function listMastodonNotifications({
  instanceOrigin,
  accessToken,
  limit = 40,
  fetchImpl = globalThis.fetch
} = {}) {
  const origin = await normalizeMastodonInstance(instanceOrigin);
  const capped = Math.max(1, Math.min(Number(limit) || 40, 80));
  const url = `${origin}/api/v1/notifications?types[]=mention&limit=${capped}`;
  const response = await safeFetch(fetchImpl, url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`
    }
  });
  const payload = await boundedJson(response, 256 * 1024, "mastodon_notifications_invalid");
  if (!response.ok || !Array.isArray(payload)) {
    throw oauthError("mastodon_notifications_failed", payload?.error || "Mastodon notifications could not be read.", 502);
  }
  return payload.map(item => {
    const status = item?.status && typeof item.status === "object" ? item.status : null;
    if (!status) return item;
    return {
      ...item,
      status: {
        ...status,
        content: stripMastodonHtml(status.content || "")
      }
    };
  });
}

export async function createMastodonStatus({
  instanceOrigin,
  accessToken,
  status,
  visibility = "public",
  inReplyToId = "",
  idempotencyKey = "",
  fetchImpl = globalThis.fetch
} = {}) {
  const origin = await normalizeMastodonInstance(instanceOrigin);
  const allowed = new Set(["public", "unlisted", "private", "direct"]);
  const body = new URLSearchParams({
    status: String(status || ""),
    visibility: allowed.has(visibility) ? visibility : "public"
  });
  if (inReplyToId) body.set("in_reply_to_id", String(inReplyToId));
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/x-www-form-urlencoded"
  };
  if (idempotencyKey) headers["Idempotency-Key"] = String(idempotencyKey).slice(0, 200);
  const response = await safeFetch(fetchImpl, `${origin}/api/v1/statuses`, {
    method: "POST",
    headers,
    body
  });
  const payload = await boundedJson(response, jsonMaxBytes, "mastodon_status_invalid");
  if (!response.ok || !payload.id) {
    throw oauthError("mastodon_status_failed", payload.error || "Mastodon did not accept the post.", 502);
  }
  return payload;
}

export function sanitizeMastodonOAuthError(error) {
  if (error instanceof MastodonOAuthError || error instanceof OAuthUrlSafetyError) {
    return { ok: false, code: error.code, error: error.message, status: error.status || 400 };
  }
  return { ok: false, code: "mastodon_unavailable", error: "Mastodon is temporarily unavailable.", status: 503 };
}

export function mastodonTokenExpiry(expiresIn) {
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(Date.now() + Math.min(seconds, 365 * 24 * 60 * 60) * 1000).toISOString();
}

export { assertSafePublicHttpsUrl };
