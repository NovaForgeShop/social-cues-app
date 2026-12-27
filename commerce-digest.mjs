// Aggregate 7-day commerce signal for the Audience Cue Engine.
// Never includes customer names, emails, addresses, or order ids.

import { sanitizeAudienceText } from "./audience-cue-engine.mjs";

export const COMMERCE_DIGEST_WINDOW_DAYS = 7;
export const COMMERCE_DIGEST_REFRESH_MS = 6 * 60 * 60 * 1000;
export const COMMERCE_DIGEST_TOKEN_CAP = 1200;

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = COMMERCE_DIGEST_WINDOW_DAYS * DAY_MS;

function money(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function observedMs(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : NaN;
}

function inRange(value, start, end) {
  const time = observedMs(value);
  return Number.isFinite(time) && time >= start && time < end;
}

function cleanName(value = "") {
  return sanitizeAudienceText(value, { maxLength: 80 });
}

const EXCLUDED_WOOCOMMERCE_STATUSES = new Set([
  "cancelled",
  "canceled",
  "refunded",
  "failed",
  "trash",
  "pending",
  "checkout-draft"
]);

function wooCommerceOrderCounts(order = {}) {
  const status = String(order.status || "").trim().toLowerCase();
  return !status || !EXCLUDED_WOOCOMMERCE_STATUSES.has(status);
}

function etsyReceiptCounts(receipt = {}) {
  if (receipt.is_canceled === true || receipt.was_canceled === true || receipt.canceled === true) return false;
  if (receipt.was_paid === false) return false;
  if (receipt.is_refunded === true || receipt.refunded === true || receipt.was_refunded === true) return false;
  const status = String(receipt.status || receipt.receipt_status || "").trim().toLowerCase();
  return !["canceled", "cancelled", "refunded", "fully refunded", "fully_refunded"].includes(status);
}

function addProduct(map, { platform, name, units, revenue }) {
  const clean = cleanName(name);
  if (!clean) return;
  const key = `${platform}:${clean.toLowerCase()}`;
  const current = map.get(key) || { platform, name: clean, units: 0, revenue: 0 };
  current.units += Math.max(0, Number(units) || 0);
  current.revenue += money(revenue);
  map.set(key, current);
}

function emptyStore(platform, extra = {}) {
  return {
    platform,
    currency: extra.currency || "",
    orders7d: 0,
    revenue7d: 0,
    prevOrders7d: 0,
    prevRevenue7d: 0,
    catalogOnly: Boolean(extra.catalogOnly),
    label: extra.label || "",
    productCount: extra.productCount || 0
  };
}

function capDigest(digest) {
  const encoded = JSON.stringify(digest);
  if (encoded.length <= COMMERCE_DIGEST_TOKEN_CAP * 4) return digest;
  return {
    ...digest,
    topProducts: (digest.topProducts || []).slice(0, 5),
    stores: (digest.stores || []).slice(0, 6)
  };
}

function publicDigestShape(digest = {}) {
  return {
    windowDays: COMMERCE_DIGEST_WINDOW_DAYS,
    stores: Array.isArray(digest.stores) ? digest.stores : [],
    topProducts: Array.isArray(digest.topProducts) ? digest.topProducts : [],
    memberships: digest.memberships && typeof digest.memberships === "object"
      ? {
          activePatrons: Math.max(0, Number(digest.memberships.activePatrons) || 0),
          newPatrons7d: Math.max(0, Number(digest.memberships.newPatrons7d) || 0),
          cancelled7d: Math.max(0, Number(digest.memberships.cancelled7d) || 0)
        }
      : { activePatrons: 0, newPatrons7d: 0, cancelled7d: 0 },
    observedAt: digest.observedAt || null
  };
}

export function commerceDigestIsFresh(digest = {}, now = Date.now(), maxAgeMs = COMMERCE_DIGEST_REFRESH_MS) {
  const observed = observedMs(digest?.observedAt);
  return Number.isFinite(observed) && now - observed < maxAgeMs;
}

export function publicCommerceDigest(digest = null) {
  if (!digest || typeof digest !== "object") return null;
  return capDigest(publicDigestShape(digest));
}

export function buildCommerceDigest({
  woocommerce = null,
  etsy = null,
  patreon = null,
  shopify = null
} = {}, { now = Date.now() } = {}) {
  const currentStart = now - WINDOW_MS;
  const previousStart = now - (WINDOW_MS * 2);
  const stores = [];
  const products = new Map();
  const memberships = { activePatrons: 0, newPatrons7d: 0, cancelled7d: 0 };

  if (woocommerce && Array.isArray(woocommerce.orders)) {
    const store = emptyStore("woocommerce", { currency: woocommerce.currency || woocommerce.orders[0]?.currency || "" });
    for (const order of woocommerce.orders) {
      if (!wooCommerceOrderCounts(order)) continue;
      const created = order.dateCreated || order.date_created || order.observedAt;
      const total = money(order.total);
      if (inRange(created, currentStart, now + DAY_MS)) {
        store.orders7d += 1;
        store.revenue7d += total;
        for (const item of Array.isArray(order.lineItems) ? order.lineItems : []) {
          addProduct(products, {
            platform: "woocommerce",
            name: item.name,
            units: item.quantity,
            revenue: item.total
          });
        }
      } else if (inRange(created, previousStart, currentStart)) {
        store.prevOrders7d += 1;
        store.prevRevenue7d += total;
      }
    }
    stores.push(store);
  }

  if (etsy && Array.isArray(etsy.receipts)) {
    const store = emptyStore("etsy", { currency: etsy.currency || "" });
    for (const receipt of etsy.receipts) {
      if (!etsyReceiptCounts(receipt)) continue;
      const created = receipt.createdAt || receipt.create_timestamp || receipt.created_timestamp;
      const createdIso = typeof created === "number" ? new Date(created * (created > 1e12 ? 1 : 1000)).toISOString() : created;
      const grand = receipt.grandtotal && typeof receipt.grandtotal === "object"
        ? money(receipt.grandtotal.amount) / Math.max(1, Number(receipt.grandtotal.divisor) || 100)
        : money(receipt.total || receipt.grandtotal);
      if (!store.currency) store.currency = receipt.grandtotal?.currency_code || receipt.currency || "";
      if (inRange(createdIso, currentStart, now + DAY_MS)) {
        store.orders7d += 1;
        store.revenue7d += grand;
        const transactions = Array.isArray(receipt.transactions) ? receipt.transactions : [];
        for (const item of transactions) {
          const price = item.price && typeof item.price === "object"
            ? money(item.price.amount) / Math.max(1, Number(item.price.divisor) || 100)
            : money(item.price);
          addProduct(products, {
            platform: "etsy",
            name: item.title || item.listing_title || item.name,
            units: item.quantity,
            revenue: price * Math.max(1, Number(item.quantity) || 1)
          });
        }
      } else if (inRange(createdIso, previousStart, currentStart)) {
        store.prevOrders7d += 1;
        store.prevRevenue7d += grand;
      }
    }
    stores.push(store);
  }

  if (patreon) {
    const campaigns = Array.isArray(patreon.campaigns) ? patreon.campaigns : [];
    const members = Array.isArray(patreon.members) ? patreon.members : [];
    memberships.activePatrons = campaigns.reduce((sum, campaign) => {
      const count = Number(campaign.patron_count ?? campaign.attributes?.patron_count ?? 0);
      return sum + (Number.isFinite(count) ? count : 0);
    }, 0);
    for (const member of members) {
      const attributes = member.attributes && typeof member.attributes === "object" ? member.attributes : member;
      const status = String(attributes.patron_status || member.patronStatus || "").toLowerCase();
      const started = attributes.pledge_relationship_start || member.pledgeRelationshipStart || "";
      if (status === "active_patron") {
        if (!memberships.activePatrons) memberships.activePatrons += 1;
        if (inRange(started, currentStart, now + DAY_MS)) memberships.newPatrons7d += 1;
      }
      if (status === "former_patron" && inRange(attributes.last_charge_date || started, currentStart, now + DAY_MS)) {
        memberships.cancelled7d += 1;
      }
    }
    stores.push({
      ...emptyStore("patreon"),
      orders7d: memberships.newPatrons7d,
      revenue7d: 0,
      label: "membership"
    });
  }

  if (shopify && Array.isArray(shopify.products)) {
    const names = shopify.products
      .map(product => cleanName(product.title || product.name || ""))
      .filter(Boolean)
      .slice(0, 8);
    stores.push({
      ...emptyStore("shopify", {
        catalogOnly: true,
        label: "catalog-only",
        productCount: shopify.products.length
      }),
      catalogProductNames: names
    });
  }

  const topProducts = [...products.values()]
    .sort((left, right) => right.revenue - left.revenue || right.units - left.units || left.name.localeCompare(right.name))
    .slice(0, 8)
    .map(item => ({
      platform: item.platform,
      name: item.name,
      units: item.units,
      revenue: Number(item.revenue.toFixed(2))
    }));

  return capDigest({
    windowDays: COMMERCE_DIGEST_WINDOW_DAYS,
    stores: stores.map(store => ({
      ...store,
      revenue7d: Number(store.revenue7d.toFixed(2)),
      prevRevenue7d: Number(store.prevRevenue7d.toFixed(2))
    })),
    topProducts,
    memberships,
    observedAt: new Date(now).toISOString()
  });
}

function previousStore(digest, platform) {
  return (Array.isArray(digest?.stores) ? digest.stores : []).find(store => store?.platform === platform) || null;
}

function previousProducts(digest, platform) {
  return (Array.isArray(digest?.topProducts) ? digest.topProducts : []).filter(item => item?.platform === platform);
}

export function finalizeCommerceDigestCollection({
  previous = null,
  sources = {},
  outcomes = {},
  connected = null,
  now = Date.now()
} = {}) {
  const platforms = ["woocommerce", "etsy", "patreon", "shopify"];
  const connectedPlatforms = Array.isArray(connected)
    ? platforms.filter(platform => connected.includes(platform))
    : platforms.filter(platform => outcomes[platform] === "ok" || outcomes[platform] === "failed");
  const succeeded = connectedPlatforms.filter(platform => outcomes[platform] === "ok");
  const unrefreshed = connectedPlatforms.filter(platform => outcomes[platform] !== "ok");
  if (!connectedPlatforms.length) {
    return previous && typeof previous === "object" ? previous : buildCommerceDigest(sources, { now });
  }
  if (!succeeded.length) return previous && typeof previous === "object" ? previous : null;

  const built = buildCommerceDigest(sources, { now });
  if (!unrefreshed.length || !previous || typeof previous !== "object") return built;

  const stores = [];
  for (const platform of platforms) {
    if (!connectedPlatforms.includes(platform)) continue;
    if (unrefreshed.includes(platform)) {
      const kept = previousStore(previous, platform);
      if (kept) stores.push(kept);
      continue;
    }
    const fresh = previousStore(built, platform);
    if (fresh) stores.push(fresh);
  }

  const topProducts = [
    ...(Array.isArray(built.topProducts) ? built.topProducts.filter(item => !unrefreshed.includes(item.platform)) : []),
    ...unrefreshed.flatMap(platform => previousProducts(previous, platform))
  ]
    .sort((left, right) => right.revenue - left.revenue || right.units - left.units || String(left.name || "").localeCompare(String(right.name || "")))
    .slice(0, 8);

  return capDigest({
    ...built,
    stores,
    topProducts,
    memberships: unrefreshed.includes("patreon") && previous.memberships && typeof previous.memberships === "object"
      ? previous.memberships
      : built.memberships
  });
}

export function commerceCueMoves(digest = {}, { audienceQuestions = [] } = {}) {
  const moves = [];
  const top = Array.isArray(digest?.topProducts) ? digest.topProducts[0] : null;
  if (top?.name) {
    const revenue = Number(top.revenue || 0);
    moves.push({
      action: `Top product ${top.name} drove $${revenue.toFixed(2)} this week — draft a post`,
      reason: "This product led the last 7 days of store sales.",
      measure: "Clicks, replies, and sales after the follow-up post",
      actionType: "compose_post",
      ctaLabel: "Draft this post",
      prefill: {
        text: `${top.name} was the top seller this week. Here's why people keep choosing it.`,
        keyword: top.name,
        platform: top.platform === "woocommerce" || top.platform === "etsy" ? "instagram" : (top.platform || "")
      }
    });
  }
  const questions = Array.isArray(audienceQuestions) ? audienceQuestions : [];
  const priceOrLink = questions.find(question => /\b(price|cost|link)\b/i.test(String(question || "")));
  if (top?.name && priceOrLink) {
    moves.push({
      action: `Shoppers keep asking about ${top.name} — set up Comment-to-DM`,
      reason: "Price and link questions are high-intent language next to this week's top product.",
      measure: "Comment-to-DM matches and checkout clicks",
      actionType: "setup_comment_to_dm",
      ctaLabel: "Set up Comment-to-DM",
      prefill: {
        text: String(priceOrLink),
        keyword: (String(priceOrLink).match(/\b(price|cost|link)\b/i) || [])[0] || top.name,
        platform: "instagram"
      }
    });
  }
  return moves;
}
