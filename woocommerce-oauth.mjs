import crypto from "node:crypto";
import {
  assertSafePublicHttpsUrl,
  normalizeSafeHttpsOrigin,
  OAuthUrlSafetyError
} from "./oauth-url-safety.mjs";

export const WOOCOMMERCE_APP_NAME = "Social Cues";
export const WOOCOMMERCE_DEFAULT_SCOPE = "read";
export const WOOCOMMERCE_ALLOWED_SCOPES = Object.freeze(["read", "read_write"]);
export const WOOCOMMERCE_STATE_TTL_MS = 15 * 60 * 1000;

export class WooCommerceOAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "WooCommerceOAuthError";
    this.code = code;
    this.status = status;
  }
}

function oauthError(code, message, status = 400) {
  return new WooCommerceOAuthError(code, message, status);
}

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

export function normalizeWooCommerceScope(value = "") {
  const scope = cleanText(value, 40).toLowerCase() || WOOCOMMERCE_DEFAULT_SCOPE;
  if (!WOOCOMMERCE_ALLOWED_SCOPES.includes(scope)) {
    throw oauthError("woocommerce_scope_invalid", "WooCommerce scope must be read or read_write.");
  }
  return scope;
}

export async function normalizeWooCommerceStoreUrl(value = "") {
  const raw = cleanText(value, 300);
  if (!raw) throw oauthError("woocommerce_store_required", "A WooCommerce store URL is required.");
  return normalizeSafeHttpsOrigin(raw);
}

export function createWooCommerceStateToken() {
  return `wc-${crypto.randomBytes(32).toString("base64url")}`;
}

export function createWooCommerceReturnToken() {
  return `wcr-${crypto.randomBytes(32).toString("base64url")}`;
}

export function woocommerceAuthorizationUrl({
  storeUrl,
  scope = WOOCOMMERCE_DEFAULT_SCOPE,
  userId,
  returnUrl,
  callbackUrl
} = {}) {
  const origin = String(storeUrl || "").replace(/\/$/, "");
  if (!origin) throw oauthError("woocommerce_store_required", "A WooCommerce store URL is required.");
  const url = new URL("/wc-auth/v1/authorize", `${origin}/`);
  url.searchParams.set("app_name", WOOCOMMERCE_APP_NAME);
  url.searchParams.set("scope", normalizeWooCommerceScope(scope));
  url.searchParams.set("user_id", String(userId || ""));
  url.searchParams.set("return_url", String(returnUrl || ""));
  url.searchParams.set("callback_url", String(callbackUrl || ""));
  return url.href;
}

export function isWooCommerceConsumerKey(value = "") {
  return /^ck_[A-Za-z0-9]{8,128}$/.test(String(value || "").trim());
}

export function isWooCommerceConsumerSecret(value = "") {
  return /^cs_[A-Za-z0-9]{8,128}$/.test(String(value || "").trim());
}

export function parseWooCommerceCallbackPayload(payload = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw oauthError("woocommerce_callback_invalid", "WooCommerce callback payload is invalid.");
  }
  const userId = cleanText(payload.user_id, 200);
  const consumerKey = cleanText(payload.consumer_key, 200);
  const consumerSecret = cleanText(payload.consumer_secret, 200);
  const keyId = cleanText(payload.key_id, 80);
  const keyPermissions = cleanText(payload.key_permissions, 40).toLowerCase();
  if (!userId) throw oauthError("woocommerce_state_missing", "WooCommerce callback is missing the one-time user_id token.", 401);
  if (!isWooCommerceConsumerKey(consumerKey) || !isWooCommerceConsumerSecret(consumerSecret)) {
    throw oauthError("woocommerce_credentials_invalid", "WooCommerce callback credentials are invalid.");
  }
  return {
    userId,
    consumerKey,
    consumerSecret,
    keyId,
    keyPermissions: WOOCOMMERCE_ALLOWED_SCOPES.includes(keyPermissions) ? keyPermissions : ""
  };
}

export function woocommerceStateExpired(record = {}, now = Date.now()) {
  const expiresAt = Date.parse(record?.expiresAt || "");
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}

export function sanitizeWooCommerceOAuthError(error) {
  if (error instanceof WooCommerceOAuthError || error instanceof OAuthUrlSafetyError) {
    return { ok: false, code: error.code, error: error.message, status: error.status || 400 };
  }
  return { ok: false, code: "woocommerce_unavailable", error: "WooCommerce is temporarily unavailable.", status: 503 };
}

export { assertSafePublicHttpsUrl };
