// Shared mapping helpers for cross-platform audience signals, live metrics,
// and TikTok privacy-level validation.

export const PROVIDER_LIVE_METRICS_CAP = 200;
export const RESPONSE_EVENTS_CAP = 500;
export const TIKTOK_PRIVACY_LEVELS = Object.freeze([
  "PUBLIC_TO_EVERYONE",
  "MUTUAL_FOLLOW_FRIENDS",
  "FOLLOWER_OF_CREATOR",
  "SELF_ONLY"
]);
export const TIKTOK_PRIVACY_LEVEL_SET = new Set(TIKTOK_PRIVACY_LEVELS);
export const BLUESKY_VOICE_REASONS = new Set(["reply", "mention", "quote"]);

function decodeHtmlEntities(value = "") {
  return String(value || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&#x0*27;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#0*60;/g, "<")
    .replace(/&#0*62;/g, ">")
    .replace(/&#x0*3c;/gi, "<")
    .replace(/&#x0*3e;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function stripHtmlTags(value = "") {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
}

export function stripHtml(value = "") {
  // Decode before stripping so encoded markup such as &lt;script&gt; cannot
  // survive as a literal tag after entity expansion. Decode &amp; last so a
  // once-encoded sequence like &amp;lt; stays plain text rather than a tag.
  let text = stripHtmlTags(decodeHtmlEntities(value));
  text = stripHtmlTags(text);
  return text.replace(/\s+/g, " ").trim();
}

export function isTikTokPrivacyLevel(value = "") {
  return TIKTOK_PRIVACY_LEVEL_SET.has(String(value || "").trim());
}

export function tiktokPrivacyChoice(value = "", { required = false } = {}) {
  const level = String(value || "").trim();
  if (!level) {
    return required
      ? { ok: false, status: 409, error: "Choose a TikTok privacy level" }
      : { ok: true, privacyLevel: "" };
  }
  if (!isTikTokPrivacyLevel(level)) {
    return { ok: false, status: 409, error: "Choose a TikTok privacy level" };
  }
  return { ok: true, privacyLevel: level };
}

export function tiktokBooleanFlag(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

export function tiktokDirectPostChoices(input = {}, { privacyLevel = "", mode = "direct" } = {}) {
  const brandOrganicToggle = tiktokBooleanFlag(input.brandOrganicToggle ?? input.brand_organic_toggle);
  const brandContentToggle = tiktokBooleanFlag(input.brandContentToggle ?? input.brand_content_toggle);
  if (brandContentToggle && privacyLevel === "SELF_ONLY") {
    return {
      ok: false,
      status: 409,
      error: "Branded Content cannot be posted with Only me visibility. Choose a public or friends privacy level."
    };
  }
  const duration = Number(input.videoDurationSec ?? input.video_duration_sec ?? input.durationSec);
  const maxDuration = Number(input.maxVideoPostDurationSec ?? input.max_video_post_duration_sec);
  if (Number.isFinite(duration) && duration > 0 && Number.isFinite(maxDuration) && maxDuration > 0 && duration > maxDuration) {
    return {
      ok: false,
      status: 409,
      error: `This TikTok video is longer than the creator's ${maxDuration}-second posting limit.`
    };
  }
  const musicUsageConfirmed = tiktokBooleanFlag(input.musicUsageConfirmed ?? input.music_usage_confirmed);
  if (mode === "direct" && input.live === true && !musicUsageConfirmed) {
    return {
      ok: false,
      status: 409,
      error: "Confirm TikTok's Music Usage Confirmation before posting."
    };
  }
  const disableFromAllow = (allowKey, snakeAllow, disableKey, snakeDisable) => {
    if (Object.hasOwn(input, allowKey) || Object.hasOwn(input, snakeAllow)) {
      return !tiktokBooleanFlag(input[allowKey] ?? input[snakeAllow]);
    }
    if (Object.hasOwn(input, disableKey) || Object.hasOwn(input, snakeDisable)) {
      return tiktokBooleanFlag(input[disableKey] ?? input[snakeDisable]);
    }
    return true;
  };
  return {
    ok: true,
    brandOrganicToggle,
    brandContentToggle,
    disableComment: disableFromAllow("allowComment", "allow_comment", "disableComment", "disable_comment"),
    disableDuet: disableFromAllow("allowDuet", "allow_duet", "disableDuet", "disable_duet"),
    disableStitch: disableFromAllow("allowStitch", "allow_stitch", "disableStitch", "disable_stitch"),
    musicUsageConfirmed
  };
}

export function mapBlueskyNotifications(payload = {}, { ownerDid = "" } = {}) {
  const notifications = Array.isArray(payload?.notifications) ? payload.notifications : [];
  const events = [];
  const engagement = { likes: 0, reposts: 0, follows: 0 };
  for (const item of notifications) {
    const reason = String(item?.reason || "").toLowerCase();
    if (reason === "like") engagement.likes += 1;
    if (reason === "repost") engagement.reposts += 1;
    if (reason === "follow") engagement.follows += 1;
    if (!BLUESKY_VOICE_REASONS.has(reason)) continue;
    const authorDid = String(item?.author?.did || "");
    if (ownerDid && authorDid && authorDid === ownerDid) continue;
    const uri = String(item?.uri || item?.cid || "");
    if (!uri) continue;
    events.push({
      provider: "bluesky",
      platform: "bluesky",
      providerEventId: uri,
      conversationId: String(item?.reasonSubject || uri),
      parentEventId: String(item?.reasonSubject || ""),
      eventType: reason,
      authorId: authorDid,
      authorName: String(item?.author?.displayName || ""),
      authorHandle: String(item?.author?.handle || ""),
      body: String(item?.record?.text || item?.record?.reply?.text || ""),
      observedAt: item?.indexedAt || item?.record?.createdAt || null,
      metadata: { reason, cid: item?.cid || "" }
    });
  }
  return { events, engagement };
}

export function mapMastodonNotifications(payload = [], { ownerAccountId = "" } = {}) {
  const notifications = Array.isArray(payload) ? payload : [];
  const events = [];
  for (const item of notifications) {
    if (String(item?.type || "") !== "mention") continue;
    const status = item?.status && typeof item.status === "object" ? item.status : {};
    const account = item?.account && typeof item.account === "object" ? item.account : {};
    const authorId = String(account.id || "");
    if (ownerAccountId && authorId && authorId === String(ownerAccountId)) continue;
    const id = String(item?.id || status.id || "");
    if (!id) continue;
    events.push({
      provider: "mastodon",
      platform: "mastodon",
      providerEventId: id,
      conversationId: String(status.in_reply_to_id || status.id || id),
      parentEventId: String(status.in_reply_to_id || ""),
      eventType: status.in_reply_to_id ? "reply" : "mention",
      authorId,
      authorName: String(account.display_name || account.username || ""),
      authorHandle: String(account.acct || account.username || ""),
      body: stripHtml(status.content || ""),
      observedAt: item?.created_at || status.created_at || null,
      metadata: { statusId: status.id || "", visibility: status.visibility || "" }
    });
  }
  return events;
}

export function mapMetaCommentToResponseEvent(comment = {}, { ownerIds = [] } = {}) {
  const fromId = String(comment.fromId || "");
  const owners = new Set((Array.isArray(ownerIds) ? ownerIds : []).map(value => String(value || "")).filter(Boolean));
  if (comment.targetAccountId) owners.add(String(comment.targetAccountId));
  if (fromId && owners.has(fromId)) return null;
  const commentId = String(comment.commentId || "");
  if (!commentId) return null;
  const platform = comment.platform === "facebook" ? "facebook" : "instagram";
  return {
    provider: platform,
    platform,
    providerEventId: commentId,
    conversationId: String(comment.mediaId || comment.targetAccountId || ""),
    parentEventId: String(comment.mediaId || ""),
    eventType: "comment",
    authorId: fromId,
    authorName: String(comment.username || ""),
    authorHandle: String(comment.username || ""),
    body: String(comment.text || ""),
    observedAt: comment.createdAt || null,
    metadata: { source: comment.source || "", live: Boolean(comment.live) }
  };
}

export function liveMetric({ label, value, source, observedAt, signal = "" }) {
  if (value === undefined || value === null || value === "") return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  return {
    label: String(label || "").slice(0, 200),
    value: String(numeric),
    kind: "live",
    source: String(source || "").slice(0, 300),
    signal: String(signal || `${label} returned by the connected provider.`).slice(0, 600),
    observedAt: observedAt || new Date().toISOString()
  };
}

export function mergeProviderLiveMetrics(existing = [], incoming = [], cap = PROVIDER_LIVE_METRICS_CAP) {
  const byKey = new Map();
  for (const metric of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!metric || metric.kind !== "live" || !metric.observedAt) continue;
    const key = `${metric.label}|${metric.source}`;
    const previous = byKey.get(key);
    if (!previous || Date.parse(metric.observedAt) >= Date.parse(previous.observedAt || 0)) {
      byKey.set(key, {
        label: String(metric.label || "").slice(0, 200),
        value: String(metric.value ?? "").slice(0, 400),
        kind: "live",
        source: String(metric.source || "").slice(0, 300),
        signal: String(metric.signal || "").slice(0, 600),
        observedAt: metric.observedAt
      });
    }
  }
  return [...byKey.values()]
    .sort((left, right) => Date.parse(right.observedAt || 0) - Date.parse(left.observedAt || 0))
    .slice(0, cap);
}

export function mergeLocalResponseEvents(existing = [], incoming = [], cap = RESPONSE_EVENTS_CAP) {
  const byKey = new Map();
  for (const event of Array.isArray(existing) ? existing : []) {
    const provider = String(event.provider || event.platform || "");
    const id = String(event.providerEventId || event.provider_event_id || event.id || "");
    if (!provider || !id) continue;
    byKey.set(`${provider}:${id}`, event);
  }
  const inserted = [];
  for (const event of Array.isArray(incoming) ? incoming : []) {
    const provider = String(event.provider || event.platform || "");
    const id = String(event.providerEventId || event.provider_event_id || event.id || "");
    if (!provider || !id) continue;
    const key = `${provider}:${id}`;
    if (byKey.has(key)) continue;
    const row = {
      id: event.id || id,
      provider,
      platform: String(event.platform || provider),
      providerEventId: id,
      provider_event_id: id,
      conversationId: event.conversationId || "",
      parentEventId: event.parentEventId || "",
      eventType: event.eventType || "response",
      event_type: event.eventType || "response",
      authorId: event.authorId || event.author?.id || "",
      authorName: event.authorName || event.author?.name || "",
      authorHandle: event.authorHandle || event.author?.handle || "",
      body: event.body || event.text || "",
      body_text: event.body || event.text || "",
      status: event.status || "unread",
      observedAt: event.observedAt || event.createdAt || new Date().toISOString(),
      observed_at: event.observedAt || event.createdAt || new Date().toISOString(),
      metadata: event.metadata && typeof event.metadata === "object" ? event.metadata : {}
    };
    byKey.set(key, row);
    inserted.push(row);
  }
  const merged = [...byKey.values()]
    .sort((left, right) => Date.parse(right.observedAt || right.observed_at || 0) - Date.parse(left.observedAt || left.observed_at || 0))
    .slice(0, cap);
  return { events: merged, inserted };
}

export function insightMetricValue(row = {}) {
  if (row?.total_value && typeof row.total_value === "object" && row.total_value.value != null) {
    return Number(row.total_value.value);
  }
  const values = Array.isArray(row?.values) ? row.values : [];
  if (values.length) return Number(values[values.length - 1]?.value);
  if (row?.value != null) return Number(row.value);
  return NaN;
}
