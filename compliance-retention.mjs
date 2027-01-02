// Scheduled retention and YouTube token revalidation helpers.
// Callers supply persistence and token-check functions so this module stays
// free of server globals and can run in local or hosted mode.

import {
  applyRetentionToModel,
  META_WEBHOOK_TTL_MS,
  RESPONSE_EVENT_TTL_MS,
  X_EVENT_TTL_MS,
  YOUTUBE_TOKEN_REVALIDATE_MS
} from "./compliance-purge.mjs";

export {
  META_WEBHOOK_TTL_MS,
  RESPONSE_EVENT_TTL_MS,
  X_EVENT_TTL_MS,
  YOUTUBE_TOKEN_REVALIDATE_MS
};

export function isoDaysAgo(days, now = new Date()) {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export async function purgeExpiredSupabaseAudienceRows({
  request,
  now = new Date(),
  enabled = false
} = {}) {
  if (!enabled || typeof request !== "function") {
    return { ok: true, skipped: true, responseEvents: 0, xEvents: 0 };
  }
  const responseCutoff = isoDaysAgo(30, now);
  const xCutoff = isoDaysAgo(7, now);
  let responseEvents = 0;
  let xEvents = 0;
  try {
    const expired = await request(`/response_events?observed_at=lt.${encodeURIComponent(responseCutoff)}&select=id&limit=300`);
    const expiredIds = Array.isArray(expired) ? expired.map(row => row.id).filter(Boolean) : [];
    if (expiredIds.length) {
      await request(`/response_events?id=in.(${expiredIds.map(id => encodeURIComponent(id)).join(",")})`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" }
      });
      responseEvents = expiredIds.length;
    }
    const expiredX = await request(`/response_events?provider=eq.x&observed_at=lt.${encodeURIComponent(xCutoff)}&select=id&limit=300`);
    const expiredXIds = Array.isArray(expiredX) ? expiredX.map(row => row.id).filter(Boolean) : [];
    if (expiredXIds.length) {
      await request(`/response_events?id=in.(${expiredXIds.map(id => encodeURIComponent(id)).join(",")})`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" }
      });
      xEvents = expiredXIds.length;
    }
    return { ok: true, skipped: false, responseEvents, xEvents };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      responseEvents,
      xEvents,
      detail: String(error?.message || error).slice(0, 300)
    };
  }
}

export function purgeExpiredLocalAudienceData(model = {}, now = Date.now()) {
  return applyRetentionToModel(model, now);
}

export function youtubeAccountNeedsRevalidation(account = {}, now = Date.now()) {
  if (String(account.platform || "").toLowerCase() !== "youtube") return false;
  if (!account.credential && !account.refreshCredential && !account.token) return false;
  const last = Date.parse(account.youtubeTokenValidatedAt || account.connectedAt || "") || 0;
  return !last || now - last >= YOUTUBE_TOKEN_REVALIDATE_MS;
}
