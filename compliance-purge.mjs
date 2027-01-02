// Pure helpers for platform disconnect and deletion purges. Server routes
// apply these to workspace models and then persist the result.

export const META_FAMILY_PLATFORMS = Object.freeze(["meta", "facebook", "instagram", "threads"]);
export const YOUTUBE_PLATFORMS = Object.freeze(["youtube"]);
export const X_PLATFORMS = Object.freeze(["x", "twitter"]);
export const SHOPIFY_PLATFORMS = Object.freeze(["shopify"]);

export const RESPONSE_EVENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const X_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const META_WEBHOOK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const YOUTUBE_TOKEN_REVALIDATE_MS = 30 * 24 * 60 * 60 * 1000;

export function normalizePlatform(value = "") {
  return String(value || "").trim().toLowerCase();
}

export function platformMatches(value, platforms = []) {
  const normalized = normalizePlatform(value);
  if (!normalized) return false;
  return platforms.some(platform => {
    const token = normalizePlatform(platform);
    if (!token) return false;
    return normalized === token
      || normalized.startsWith(`${token}_`)
      || normalized.startsWith(`${token}-`)
      || normalized.startsWith(`${token}:`)
      || normalized.startsWith(`${token} `);
  });
}

export function recordMatchesPlatforms(record = {}, platforms = []) {
  return platformMatches(record.provider, platforms)
    || platformMatches(record.platform, platforms)
    || platformMatches(record.source, platforms)
    || platformMatches(record.oauthProvider, platforms);
}

export function purgePlatformRecords(list, platforms = []) {
  if (!Array.isArray(list)) return { next: list, removed: 0 };
  const next = list.filter(item => !recordMatchesPlatforms(item, platforms));
  return { next, removed: list.length - next.length };
}

export function purgeModelPlatformData(model = {}, platforms = []) {
  const purged = {
    responseEvents: 0,
    providerLiveMetrics: 0,
    responses: 0,
    metaWebhookEvents: 0,
    audienceIntelligence: false
  };
  if (!model || typeof model !== "object") return purged;

  if (Array.isArray(model.responseEvents)) {
    const result = purgePlatformRecords(model.responseEvents, platforms);
    model.responseEvents = result.next;
    purged.responseEvents = result.removed;
  }
  if (Array.isArray(model.providerLiveMetrics)) {
    const result = purgePlatformRecords(model.providerLiveMetrics, platforms);
    model.providerLiveMetrics = result.next;
    purged.providerLiveMetrics = result.removed;
  }
  if (Array.isArray(model.responses)) {
    const result = purgePlatformRecords(model.responses, platforms);
    model.responses = result.next;
    purged.responses = result.removed;
  }
  if (platforms.some(platform => META_FAMILY_PLATFORMS.includes(platform)) && Array.isArray(model.metaWebhookEvents)) {
    purged.metaWebhookEvents = model.metaWebhookEvents.length;
    model.metaWebhookEvents = [];
  }
  if (model.audienceIntelligence) {
    model.audienceIntelligence = null;
    purged.audienceIntelligence = true;
  }
  return purged;
}

export function eventTimestamp(record = {}) {
  return Date.parse(record.observedAt || record.observed_at || record.receivedAt || record.createdAt || record.created_at || "") || 0;
}

export function retainFreshEvents(list, { now = Date.now(), ttlMs = RESPONSE_EVENT_TTL_MS, platforms = null, platformTtlMs = null } = {}) {
  if (!Array.isArray(list)) return { next: list, removed: 0 };
  const next = list.filter(item => {
    const stamp = eventTimestamp(item);
    if (!stamp) return true;
    const age = now - stamp;
    if (platforms && platformTtlMs && recordMatchesPlatforms(item, platforms)) return age <= platformTtlMs;
    return age <= ttlMs;
  });
  return { next, removed: list.length - next.length };
}

export function applyRetentionToModel(model = {}, now = Date.now()) {
  const purged = { responseEvents: 0, xEvents: 0, metaWebhookEvents: 0, responses: 0 };
  if (!model || typeof model !== "object") return purged;
  if (Array.isArray(model.responseEvents)) {
    const xPurged = retainFreshEvents(model.responseEvents, {
      now,
      ttlMs: RESPONSE_EVENT_TTL_MS,
      platforms: X_PLATFORMS,
      platformTtlMs: X_EVENT_TTL_MS
    });
    model.responseEvents = xPurged.next;
    purged.responseEvents = xPurged.removed;
  }
  if (Array.isArray(model.responses)) {
    const result = retainFreshEvents(model.responses, { now, ttlMs: RESPONSE_EVENT_TTL_MS });
    model.responses = result.next;
    purged.responses = result.removed;
  }
  if (Array.isArray(model.metaWebhookEvents)) {
    const result = retainFreshEvents(model.metaWebhookEvents, { now, ttlMs: META_WEBHOOK_TTL_MS });
    model.metaWebhookEvents = result.next;
    purged.metaWebhookEvents = result.removed;
  }
  return purged;
}

export function youtubeAiConsentGranted(model = {}) {
  return model?.settings?.youtubeAiConsent === true || model?.settings?.openaiAudienceConsent === true;
}

export function excludePlatformsFromCueEngineInput({ events = [], liveMetrics = [], platforms = [] } = {}) {
  return {
    events: (Array.isArray(events) ? events : []).filter(item => !recordMatchesPlatforms(item, platforms)),
    liveMetrics: (Array.isArray(liveMetrics) ? liveMetrics : []).filter(item => !recordMatchesPlatforms(item, platforms))
  };
}

