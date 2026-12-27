import {
  assertSafePublicHttpsUrl,
  OAuthUrlSafetyError
} from "./oauth-url-safety.mjs";
import {
  isWooCommerceConsumerKey,
  isWooCommerceConsumerSecret,
  normalizeWooCommerceStoreUrl,
  WooCommerceOAuthError
} from "./woocommerce-oauth.mjs";

const jsonMaxBytes = 256 * 1024;

function oauthError(code, message, status = 400) {
  return new WooCommerceOAuthError(code, message, status);
}

async function boundedJson(response, maxBytes, code) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw oauthError(code, "WooCommerce returned an oversized response.", 502);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxBytes) throw oauthError(code, "WooCommerce returned an oversized response.", 502);
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    throw oauthError(code, "WooCommerce returned an invalid JSON response.", 502);
  }
}

function basicAuthHeader(consumerKey, consumerSecret) {
  return `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`, "utf8").toString("base64")}`;
}

async function safeFetch(fetchImpl, url, init = {}) {
  await assertSafePublicHttpsUrl(url);
  return fetchImpl(url, { ...init, redirect: "error" });
}

function restUrl(storeUrl, pathname, search = {}) {
  const url = new URL(pathname, `${String(storeUrl || "").replace(/\/$/, "")}/`);
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return url.href;
}

async function woocommerceGet({
  storeUrl,
  consumerKey,
  consumerSecret,
  pathname,
  search = {},
  fetchImpl = globalThis.fetch
} = {}) {
  const origin = await normalizeWooCommerceStoreUrl(storeUrl);
  if (!isWooCommerceConsumerKey(consumerKey) || !isWooCommerceConsumerSecret(consumerSecret)) {
    throw oauthError("woocommerce_credentials_invalid", "WooCommerce credentials are invalid.");
  }
  const response = await safeFetch(fetchImpl, restUrl(origin, pathname, search), {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: basicAuthHeader(consumerKey, consumerSecret)
    }
  });
  const payload = await boundedJson(response, jsonMaxBytes, "woocommerce_response_invalid");
  return { response, payload, origin };
}

export async function verifyWooCommerceCredentials({
  storeUrl,
  consumerKey,
  consumerSecret,
  fetchImpl = globalThis.fetch
} = {}) {
  const statusAttempt = await woocommerceGet({
    storeUrl,
    consumerKey,
    consumerSecret,
    pathname: "/wp-json/wc/v3/system_status",
    fetchImpl
  });
  if (statusAttempt.response.ok && statusAttempt.payload && typeof statusAttempt.payload === "object") {
    return {
      storeUrl: statusAttempt.origin,
      verifiedVia: "system_status",
      environment: statusAttempt.payload.environment || null,
      settings: statusAttempt.payload.settings || null
    };
  }
  const productsAttempt = await woocommerceGet({
    storeUrl,
    consumerKey,
    consumerSecret,
    pathname: "/wp-json/wc/v3/products",
    search: { per_page: 1 },
    fetchImpl
  });
  if (!productsAttempt.response.ok || !Array.isArray(productsAttempt.payload)) {
    throw oauthError("woocommerce_credentials_rejected", "WooCommerce rejected the store credentials.", 502);
  }
  return {
    storeUrl: productsAttempt.origin,
    verifiedVia: "products",
    environment: null,
    settings: null
  };
}

function publicProduct(product = {}) {
  return {
    id: product.id ?? null,
    name: product.name || "",
    slug: product.slug || "",
    permalink: product.permalink || "",
    status: product.status || "",
    type: product.type || "",
    sku: product.sku || "",
    price: product.price || "",
    regularPrice: product.regular_price || "",
    salePrice: product.sale_price || "",
    stockStatus: product.stock_status || "",
    stockQuantity: product.stock_quantity ?? null,
    dateModified: product.date_modified || product.date_modified_gmt || ""
  };
}

function publicLineItem(item = {}) {
  return {
    productId: item.product_id ?? item.productId ?? null,
    name: item.name || "",
    quantity: Number(item.quantity || 0) || 0,
    total: item.total || ""
  };
}

function publicOrder(order = {}) {
  const lineItems = Array.isArray(order.line_items) ? order.line_items.map(publicLineItem) : [];
  return {
    id: order.id ?? null,
    number: order.number || "",
    status: order.status || "",
    currency: order.currency || "",
    total: order.total || "",
    dateCreated: order.date_created || order.date_created_gmt || "",
    paymentMethodTitle: order.payment_method_title || "",
    lineItemCount: lineItems.length,
    lineItems
  };
}

export async function fetchWooCommerceProducts({
  storeUrl,
  consumerKey,
  consumerSecret,
  perPage = 20,
  fetchImpl = globalThis.fetch
} = {}) {
  const limit = Math.max(1, Math.min(Number(perPage) || 20, 50));
  const { response, payload, origin } = await woocommerceGet({
    storeUrl,
    consumerKey,
    consumerSecret,
    pathname: "/wp-json/wc/v3/products",
    search: { per_page: limit },
    fetchImpl
  });
  if (!response.ok || !Array.isArray(payload)) {
    throw oauthError("woocommerce_products_failed", "WooCommerce products could not be read.", 502);
  }
  return { storeUrl: origin, products: payload.map(publicProduct) };
}

export async function fetchWooCommerceOrders({
  storeUrl,
  consumerKey,
  consumerSecret,
  perPage = 20,
  after = "",
  before = "",
  fetchImpl = globalThis.fetch
} = {}) {
  const limit = Math.max(1, Math.min(Number(perPage) || 20, 100));
  const { response, payload, origin } = await woocommerceGet({
    storeUrl,
    consumerKey,
    consumerSecret,
    pathname: "/wp-json/wc/v3/orders",
    search: { per_page: limit, after, before },
    fetchImpl
  });
  if (!response.ok || !Array.isArray(payload)) {
    throw oauthError("woocommerce_orders_failed", "WooCommerce orders could not be read.", 502);
  }
  return { storeUrl: origin, orders: payload.map(publicOrder) };
}

export async function fetchWooCommerceStoreSummary({
  storeUrl,
  consumerKey,
  consumerSecret,
  fetchImpl = globalThis.fetch
} = {}) {
  const verified = await verifyWooCommerceCredentials({ storeUrl, consumerKey, consumerSecret, fetchImpl });
  const [products, orders] = await Promise.all([
    fetchWooCommerceProducts({ storeUrl, consumerKey, consumerSecret, perPage: 10, fetchImpl }).catch(() => ({ products: [] })),
    fetchWooCommerceOrders({ storeUrl, consumerKey, consumerSecret, perPage: 10, fetchImpl }).catch(() => ({ orders: [] }))
  ]);
  const orderTotals = (orders.orders || []).reduce((sum, order) => sum + Number(order.total || 0), 0);
  return {
    storeUrl: verified.storeUrl,
    verifiedVia: verified.verifiedVia,
    environment: verified.environment
      ? {
          homeUrl: verified.environment.home_url || verified.environment.site_url || verified.storeUrl,
          version: verified.environment.version || "",
          wpVersion: verified.environment.wp_version || ""
        }
      : { homeUrl: verified.storeUrl, version: "", wpVersion: "" },
    productCount: (products.products || []).length,
    orderCount: (orders.orders || []).length,
    recentOrderTotal: Number.isFinite(orderTotals) ? orderTotals : 0,
    products: products.products || [],
    orders: orders.orders || []
  };
}

export function sanitizeWooCommerceClientError(error) {
  if (error instanceof WooCommerceOAuthError || error instanceof OAuthUrlSafetyError) {
    return { ok: false, code: error.code, error: error.message, status: error.status || 400 };
  }
  return { ok: false, code: "woocommerce_unavailable", error: "WooCommerce is temporarily unavailable.", status: 503 };
}
