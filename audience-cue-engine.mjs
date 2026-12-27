// Deterministic Audience Cue Engine: Signal Score, sanitized voice digest,
// local brief, evidence hashing, and viral-safe spend helpers.
// OpenAI is never required for a usable brief.

import { createHash } from "node:crypto";

export const CUE_ENGINE_MODEL = "social-cues-cue-engine-v2";
export const CUE_ENGINE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const CUE_ENGINE_EVENT_LIMIT = 500;
export const CUE_ENGINE_DIGEST_TOKEN_CAP = 1800;
export const SIGNAL_SCORE_DEEP_THRESHOLD = 60;

export const CUE_ACTION_TYPES = Object.freeze([
  "compose_post",
  "review_replies",
  "setup_comment_to_dm",
  "connect_platform"
]);

export const OPENAI_CUE_MONTHLY_COST_CAPS_MICROUSD = Object.freeze({
  free: 50_000,
  trial: 150_000,
  starter: 500_000,
  pro: 2_000_000,
  studio: 8_000_000
});

const TIER_ALIASES = Object.freeze({
  free: "free",
  unpaid: "free",
  none: "free",
  trial: "trial",
  alpha: "trial",
  founder_alpha: "trial",
  "founder-alpha": "trial",
  starter: "starter",
  business: "starter",
  pro: "pro",
  growth: "pro",
  studio: "studio",
  agency: "studio",
  owner: "studio",
  "owner-full-access": "studio"
});

const STOP_WORDS = new Set([
  "about", "after", "again", "also", "been", "before", "being", "could", "from", "have", "into", "just", "more",
  "most", "only", "other", "over", "really", "should", "some", "than", "that", "their", "them", "then", "there",
  "these", "they", "this", "through", "very", "want", "what", "when", "where", "which", "while", "with", "would",
  "your", "youre", "https", "http", "social", "cues", "please", "thanks", "thank"
]);

const QUESTION_STARTERS = /^(how|what|when|where|why|who|which|can|could|do|does|did|is|are|will|would|price|cost|link)\b/i;
const PENDING_STATUSES = new Set(["unread", "needs_reply", "drafted"]);
const HANDLED_STATUSES = new Set(["read", "approved", "replied", "moderated", "ignored"]);
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const OBFUSCATED_EMAIL_RE = /\b[A-Z0-9._%+-]+\s*(?:\[at\]|\(at\)|\sat\s)\s*[A-Z0-9.-]+\s*(?:\[dot\]|\(dot\)|\sdot\s|\.)\s*[A-Z]{2,}\b/gi;
const PHONE_RE = /(?:\+|00)\d{1,3}(?:[\s.-]?\(?\d{1,4}\)?){2,6}\d|\b(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/g;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s]+/gi;
const BARE_DOMAIN_RE = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/gi;
const TOKEN_RE = /\b(?:sk-|sk_|pk_|rk_|ghp_|gho_|github_pat_|xoxb-|xoxp-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._\-]{8,})[A-Za-z0-9._\-]*/gi;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function utcMonthKey(now = Date.now()) {
  const date = new Date(now);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function utcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

export function normalizeCuePlanTier(value = "") {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return "free";
  if (TIER_ALIASES[normalized]) return TIER_ALIASES[normalized];
  if (normalized.includes("studio") || normalized.includes("agency") || normalized.includes("owner")) return "studio";
  if (normalized.includes("pro") || normalized.includes("growth")) return "pro";
  if (normalized.includes("starter") || normalized.includes("business")) return "starter";
  if (normalized.includes("trial") || normalized.includes("alpha")) return "trial";
  return "free";
}

export function workspaceCuePlanTier(user = {}, entitlement = null) {
  const source = entitlement && typeof entitlement === "object" ? entitlement : (user?.entitlement || {});
  return normalizeCuePlanTier(
    source.selectedPlan
    || source.tier
    || source.access
    || user?.plan
    || ""
  );
}

export function monthlyCostCapMicroUsdForTier(tier = "free", override = null) {
  const numericOverride = Number(override);
  if (Number.isFinite(numericOverride) && numericOverride > 0) return Math.floor(numericOverride);
  const normalized = normalizeCuePlanTier(tier);
  return OPENAI_CUE_MONTHLY_COST_CAPS_MICROUSD[normalized] || OPENAI_CUE_MONTHLY_COST_CAPS_MICROUSD.free;
}

export function estimateOpenaiCostMicroUsd(usage = {}, rates = {}) {
  const inputTokens = Math.max(0, Number(usage.input_tokens || usage.inputTokens || 0));
  const outputTokens = Math.max(0, Number(usage.output_tokens || usage.outputTokens || 0));
  const inputRate = Math.max(0, Number(rates.inputCostPerMillionMicroUsd || 400_000));
  const outputRate = Math.max(0, Number(rates.outputCostPerMillionMicroUsd || 1_600_000));
  return Math.round(inputTokens * inputRate / 1_000_000 + outputTokens * outputRate / 1_000_000);
}

export function emptyOpenaiCueSpend(now = Date.now()) {
  return {
    period: utcMonthKey(now),
    costMicroUsd: 0,
    requestCount: 0,
    lastGeneratedAt: null,
    lastCostMicroUsd: 0,
    updatedAt: new Date(now).toISOString()
  };
}

export function normalizeOpenaiCueSpend(spend = {}, now = Date.now()) {
  const currentPeriod = utcMonthKey(now);
  const source = spend && typeof spend === "object" ? spend : {};
  const rolledOver = String(source.period || "") !== currentPeriod;
  return {
    period: currentPeriod,
    costMicroUsd: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.costMicroUsd || 0))),
    requestCount: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.requestCount || 0))),
    lastGeneratedAt: rolledOver ? null : (source.lastGeneratedAt || null),
    lastCostMicroUsd: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.lastCostMicroUsd || 0))),
    updatedAt: rolledOver ? new Date(now).toISOString() : (source.updatedAt || new Date(now).toISOString())
  };
}

export function retainServerOwnedOpenaiCueSpend(incomingSpend, existingSpend, now = Date.now()) {
  if (existingSpend && typeof existingSpend === "object") return normalizeOpenaiCueSpend(existingSpend, now);
  return emptyOpenaiCueSpend(now);
}

export function publicOpenaiCueSpend(spend = {}, { tier = "free", capOverride = null, now = Date.now() } = {}) {
  const normalized = normalizeOpenaiCueSpend(spend, now);
  const monthlyCostLimitMicroUsd = monthlyCostCapMicroUsdForTier(tier, capOverride);
  return {
    period: normalized.period,
    periodKind: "utc-month",
    tier: normalizeCuePlanTier(tier),
    costMicroUsd: normalized.costMicroUsd,
    monthlyCostLimitMicroUsd,
    remainingMicroUsd: Math.max(0, monthlyCostLimitMicroUsd - normalized.costMicroUsd),
    requestCount: normalized.requestCount,
    lastGeneratedAt: normalized.lastGeneratedAt
  };
}

export function recordOpenaiCueSpend(spend = {}, costMicroUsd = 0, now = Date.now()) {
  const normalized = normalizeOpenaiCueSpend(spend, now);
  const cost = Math.max(0, Math.floor(Number(costMicroUsd || 0)));
  return {
    ...normalized,
    costMicroUsd: normalized.costMicroUsd + cost,
    requestCount: normalized.requestCount + 1,
    lastGeneratedAt: new Date(now).toISOString(),
    lastCostMicroUsd: cost,
    updatedAt: new Date(now).toISOString()
  };
}

export function reserveOpenaiCueSpend(spend = {}, reserveMicroUsd = 0, now = Date.now()) {
  return recordOpenaiCueSpend(spend, reserveMicroUsd, now);
}

export function settleOpenaiCueSpend(spend = {}, reservedMicroUsd = 0, actualMicroUsd = 0, { failed = false } = {}, now = Date.now()) {
  const normalized = normalizeOpenaiCueSpend(spend, now);
  const reserved = Math.max(0, Math.floor(Number(reservedMicroUsd || 0)));
  const actual = failed ? 0 : Math.max(0, Math.floor(Number(actualMicroUsd || 0)));
  return {
    ...normalized,
    costMicroUsd: Math.max(0, normalized.costMicroUsd - reserved + actual),
    requestCount: failed ? Math.max(0, normalized.requestCount - 1) : normalized.requestCount,
    lastGeneratedAt: failed ? normalized.lastGeneratedAt : new Date(now).toISOString(),
    lastCostMicroUsd: failed ? normalized.lastCostMicroUsd : actual,
    updatedAt: new Date(now).toISOString()
  };
}

export function emptyGlobalOpenaiSpend(period = "") {
  return {
    period: String(period || ""),
    costMicroUsd: 0,
    requestCount: 0,
    updatedAt: new Date().toISOString()
  };
}

export function normalizeGlobalOpenaiSpend(spend = {}, period = "") {
  const source = spend && typeof spend === "object" ? spend : {};
  const expected = String(period || source.period || "");
  const rolledOver = expected && String(source.period || "") !== expected;
  return {
    period: expected,
    costMicroUsd: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.costMicroUsd || 0))),
    requestCount: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.requestCount || 0))),
    updatedAt: rolledOver ? new Date().toISOString() : (source.updatedAt || new Date().toISOString())
  };
}

export function recordGlobalOpenaiSpend(spend = {}, costMicroUsd = 0, period = "") {
  const normalized = normalizeGlobalOpenaiSpend(spend, period);
  return {
    ...normalized,
    costMicroUsd: normalized.costMicroUsd + Math.max(0, Math.floor(Number(costMicroUsd || 0))),
    requestCount: normalized.requestCount + 1,
    updatedAt: new Date().toISOString()
  };
}

export function settleGlobalOpenaiSpend(spend = {}, reservedMicroUsd = 0, actualMicroUsd = 0, { failed = false } = {}, period = "") {
  const normalized = normalizeGlobalOpenaiSpend(spend, period);
  const reserved = Math.max(0, Math.floor(Number(reservedMicroUsd || 0)));
  const actual = failed ? 0 : Math.max(0, Math.floor(Number(actualMicroUsd || 0)));
  return {
    ...normalized,
    costMicroUsd: Math.max(0, normalized.costMicroUsd - reserved + actual),
    requestCount: failed ? Math.max(0, normalized.requestCount - 1) : normalized.requestCount,
    updatedAt: new Date().toISOString()
  };
}

export function sanitizeAudienceText(value = "", { maxLength = 280 } = {}) {
  let text = String(value || "");
  text = text.replace(CONTROL_RE, " ");
  text = text.replace(EMAIL_RE, "[email]");
  text = text.replace(OBFUSCATED_EMAIL_RE, "[email]");
  text = text.replace(PHONE_RE, "[phone]");
  text = text.replace(URL_RE, "[link]");
  text = text.replace(BARE_DOMAIN_RE, "[link]");
  text = text.replace(TOKEN_RE, "[token]");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 1)).trim()}…`;
  return text;
}

function eventBody(event = {}) {
  return event.body_text || event.body || event.text || "";
}

function eventProvider(event = {}) {
  return String(event.provider || event.platform || "").trim().toLowerCase();
}

function eventStatus(event = {}) {
  return String(event.status || "unread").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function eventObservedAt(event = {}) {
  return event.observed_at || event.observedAt || event.created_at || event.createdAt || null;
}

function eventDedupeKey(event = {}) {
  const id = String(event.provider_event_id || event.providerEventId || event.id || "").trim();
  if (id) return `${eventProvider(event)}:${id}`;
  return `${eventProvider(event)}:${sanitizeAudienceText(eventBody(event), { maxLength: 160 }).toLowerCase()}:${eventObservedAt(event) || ""}`;
}

export function isLiveTimestampedMetric(metric = {}) {
  return String(metric?.kind || "") === "live" && Boolean(metric?.observedAt);
}

export function liveTimestampedMetrics(metrics = []) {
  return (Array.isArray(metrics) ? metrics : [])
    .filter(isLiveTimestampedMetric)
    .map(metric => ({
      label: String(metric.label || "").slice(0, 200),
      value: String(metric.value ?? "").slice(0, 400),
      kind: "live",
      source: String(metric.source || "").slice(0, 300),
      signal: String(metric.signal || "").slice(0, 600),
      observedAt: metric.observedAt
    }));
}

export function connectedPlatformIds(accounts = []) {
  const ids = new Set();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || account.disabled) continue;
    const status = String(account.status || "").toLowerCase();
    if (status && status !== "connected") continue;
    const platform = String(account.platform || account.oauthProvider || "").trim().toLowerCase();
    if (platform) ids.add(platform);
  }
  return [...ids].sort();
}

function platformAliases(platform = "") {
  const id = String(platform || "").trim().toLowerCase();
  if (id === "facebook" || id === "instagram" || id === "meta") return ["facebook", "instagram", "meta"];
  if (id === "x" || id === "twitter") return ["x", "twitter"];
  return id ? [id] : [];
}

function sourceNamesPlatform(source = "", platform = "") {
  const haystack = String(source || "").toLowerCase();
  return platformAliases(platform).some(alias => alias && haystack.includes(alias));
}

function eventMatchesConnectedPlatform(provider = "", connected = new Set()) {
  const value = String(provider || "").trim().toLowerCase();
  if (!value || !connected.size) return "";
  if (connected.has(value)) return value;
  for (const platform of connected) {
    if (platformAliases(platform).includes(value) || platformAliases(value).includes(platform)) return platform;
  }
  return "";
}

function platformsProducingSignal({ accounts = [], liveMetrics = [], events = [] } = {}) {
  const connected = new Set(connectedPlatformIds(accounts));
  const producing = new Set();
  if (!connected.size) return [];
  for (const metric of liveMetrics) {
    const source = `${metric.source || ""} ${metric.label || ""}`;
    for (const platform of connected) {
      if (sourceNamesPlatform(source, platform)) producing.add(platform);
    }
  }
  for (const event of events) {
    const matched = eventMatchesConnectedPlatform(eventProvider(event), connected);
    if (matched) producing.add(matched);
  }
  return [...producing].sort();
}

function scoreFromCount(count, { fullAt, points = 25 } = {}) {
  const safeCount = Math.max(0, Number(count) || 0);
  if (safeCount <= 0) return 0;
  return Math.max(0, Math.min(points, Math.round((safeCount / fullAt) * points)));
}

function evidenceTierForScore(score = 0) {
  if (score >= 70) return "live";
  if (score >= 35) return "mixed";
  return "limited";
}

export function sevenDayEvents(events = [], now = Date.now()) {
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  return (Array.isArray(events) ? events : [])
    .filter(event => {
      const observed = Date.parse(eventObservedAt(event) || "");
      return Number.isFinite(observed) && observed >= cutoff;
    })
    .slice(0, CUE_ENGINE_EVENT_LIMIT);
}

export function buildAudienceVoiceDigest(events = [], { now = Date.now(), limit = CUE_ENGINE_EVENT_LIMIT } = {}) {
  const recent = sevenDayEvents(events, now).slice(0, Math.max(1, Math.min(CUE_ENGINE_EVENT_LIMIT, Number(limit) || CUE_ENGINE_EVENT_LIMIT)));
  const seen = new Set();
  const sanitizedEvents = [];
  for (const event of recent) {
    const key = eventDedupeKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    const text = sanitizeAudienceText(eventBody(event), { maxLength: 280 });
    if (!text) continue;
    sanitizedEvents.push({
      provider: eventProvider(event) || "unknown",
      status: eventStatus(event),
      text,
      observedAt: eventObservedAt(event)
    });
  }

  const termCounts = new Map();
  for (const event of sanitizedEvents) {
    const words = event.text.toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) || [];
    const unique = new Set(words);
    for (const word of unique) {
      if (STOP_WORDS.has(word) || /^\d+$/.test(word) || word.startsWith("[")) continue;
      termCounts.set(word, (termCounts.get(word) || 0) + 1);
    }
  }
  const repeatedTerms = [...termCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 8)
    .map(([term, count]) => ({ term, count }));

  const questions = [];
  const questionSeen = new Set();
  for (const event of sanitizedEvents) {
    const snippet = event.text;
    const isQuestion = snippet.endsWith("?") || QUESTION_STARTERS.test(snippet);
    if (!isQuestion) continue;
    const compact = sanitizeAudienceText(snippet, { maxLength: 140 });
    const key = compact.toLowerCase();
    if (!compact || questionSeen.has(key)) continue;
    questionSeen.add(key);
    questions.push(compact);
    if (questions.length >= 8) break;
  }

  const providerBreakdown = {};
  for (const event of sanitizedEvents) {
    providerBreakdown[event.provider] = (providerBreakdown[event.provider] || 0) + 1;
  }
  const replyNeeded = sanitizedEvents.filter(event => PENDING_STATUSES.has(event.status)).length;
  const handled = sanitizedEvents.filter(event => HANDLED_STATUSES.has(event.status)).length;

  const digest = {
    windowDays: 7,
    eventCount: sanitizedEvents.length,
    replyNeeded,
    handledCount: handled,
    repeatedTerms,
    audienceQuestions: questions,
    providerBreakdown,
    snippets: sanitizedEvents.slice(0, 12).map(event => event.text)
  };
  return capDigestTokens(digest);
}

function capDigestTokens(digest) {
  const encoded = JSON.stringify(digest);
  if (encoded.length <= CUE_ENGINE_DIGEST_TOKEN_CAP * 4) return digest;
  return {
    ...digest,
    snippets: digest.snippets.slice(0, 6),
    audienceQuestions: digest.audienceQuestions.slice(0, 5),
    repeatedTerms: digest.repeatedTerms.slice(0, 5)
  };
}

function nextMove({ action, reason, measure, actionType, ctaLabel, prefill = {} }) {
  return {
    action,
    reason,
    measure,
    actionType,
    ctaLabel,
    prefill: {
      text: String(prefill.text || ""),
      keyword: String(prefill.keyword || ""),
      platform: String(prefill.platform || "")
    }
  };
}

export function computeSignalScore({
  accounts = [],
  metrics = [],
  events = [],
  commerceDigest = null,
  now = Date.now()
} = {}) {
  const liveMetrics = liveTimestampedMetrics(metrics);
  const recentEvents = sevenDayEvents(events, now);
  const digest = buildAudienceVoiceDigest(recentEvents, { now });
  const producingPlatforms = platformsProducingSignal({ accounts, liveMetrics, events: recentEvents });
  const pending = recentEvents.filter(event => PENDING_STATUSES.has(eventStatus(event))).length;
  const handled = recentEvents.filter(event => HANDLED_STATUSES.has(eventStatus(event))).length;
  const responseCount = recentEvents.length;

  const platformScore = scoreFromCount(producingPlatforms.length, { fullAt: 5 });
  const metricScore = scoreFromCount(liveMetrics.length, { fullAt: 6 });
  const responseScore = scoreFromCount(responseCount, { fullAt: 20 });
  let responsivenessScore = 0;
  let responsivenessHint = "No audience responses yet. Publish once, then reply quickly so Social Cues can measure turnaround.";
  if (responseCount > 0) {
    const ratio = handled / Math.max(1, handled + pending);
    responsivenessScore = Math.max(0, Math.min(25, Math.round(ratio * 25)));
    responsivenessHint = pending
      ? `${pending} response${pending === 1 ? "" : "s"} still need a reply. Clear the backlog to raise this pillar.`
      : "Recent responses are handled. Keep reply time short to hold this pillar.";
  }

  const pillars = {
    platforms: {
      id: "platforms",
      label: "Connected Platforms",
      score: platformScore,
      max: 25,
      count: producingPlatforms.length,
      platforms: producingPlatforms,
      hint: producingPlatforms.length
        ? `${producingPlatforms.length} platform${producingPlatforms.length === 1 ? "" : "s"} producing live data or responses.`
        : "Connect a platform and sync live data or responses to start this pillar."
    },
    metrics: {
      id: "metrics",
      label: "Live Metrics Synced",
      score: metricScore,
      max: 25,
      count: liveMetrics.length,
      hint: liveMetrics.length
        ? `${liveMetrics.length} fresh live metric${liveMetrics.length === 1 ? "" : "s"} with timestamps.`
        : "Refresh insights so Social Cues can count timestamped live provider metrics."
    },
    responses: {
      id: "responses",
      label: "Audience Responses",
      score: responseScore,
      max: 25,
      count: responseCount,
      hint: responseCount
        ? `${responseCount} audience response${responseCount === 1 ? "" : "s"} in the last 7 days.`
        : "No comments, mentions, or DMs in the last 7 days. Publish and invite replies."
    },
    responsiveness: {
      id: "responsiveness",
      label: "Reply Responsiveness",
      score: responsivenessScore,
      max: 25,
      count: responseCount,
      handled,
      pending,
      hint: responsivenessHint
    }
  };

  const score = pillars.platforms.score + pillars.metrics.score + pillars.responses.score + pillars.responsiveness.score;
  const actions = [];
  if (!producingPlatforms.length) {
    actions.push(nextMove({
      action: "Connect a platform that can return live data",
      reason: "Signal Score cannot rise until at least one platform produces live metrics or responses.",
      measure: "Connected platforms producing live data",
      actionType: "connect_platform",
      ctaLabel: "Connect a platform"
    }));
  }
  if (pending) {
    actions.push(nextMove({
      action: `Review ${pending} response${pending === 1 ? "" : "s"} that need attention`,
      reason: "Handled replies raise responsiveness and create the next measurable audience signal.",
      measure: "Resolved responses and reply turnaround time",
      actionType: "review_replies",
      ctaLabel: `Review ${pending} repl${pending === 1 ? "y" : "ies"}`
    }));
  }
  if (digest.repeatedTerms[0]) {
    actions.push(nextMove({
      action: `Draft a follow-up around “${digest.repeatedTerms[0].term}”`,
      reason: "This is the most repeated audience term in the last 7 days.",
      measure: "Replies, saves, and click-through versus the previous post",
      actionType: "compose_post",
      ctaLabel: "Draft this post",
      prefill: {
        text: `You asked about ${digest.repeatedTerms[0].term}. Here's the clear answer.`,
        keyword: digest.repeatedTerms[0].term,
        platform: producingPlatforms[0] || ""
      }
    }));
  } else if (digest.audienceQuestions[0]) {
    const keyword = (digest.audienceQuestions[0].match(/\b(price|cost|link|guide)\b/i) || [])[0] || "";
    actions.push(nextMove({
      action: "Answer the latest audience question in a post",
      reason: "Audience questions are the highest-intent language in the current digest.",
      measure: "Replies and saves on the follow-up post",
      actionType: keyword ? "setup_comment_to_dm" : "compose_post",
      ctaLabel: keyword ? "Set up Comment-to-DM" : "Draft this post",
      prefill: {
        text: digest.audienceQuestions[0],
        keyword,
        platform: producingPlatforms[0] || "instagram"
      }
    }));
  }
  if (!actions.length) {
    actions.push(nextMove({
      action: liveMetrics.length ? "Publish one controlled follow-up and compare the next snapshot" : "Publish a baseline post on one connected platform",
      reason: liveMetrics.length
        ? "A single-variable follow-up makes the next result easier to interpret."
        : "The Cue Engine needs real traffic before it can make behavioral claims.",
      measure: "Reach, replies, saves, clicks, and follower change after 24 hours",
      actionType: producingPlatforms.length ? "compose_post" : "connect_platform",
      ctaLabel: producingPlatforms.length ? "Draft this post" : "Connect a platform",
      prefill: { text: "", keyword: "", platform: producingPlatforms[0] || "" }
    }));
  }

  const commerceMoves = commerceCueMovesFromDigest(commerceDigest, digest.audienceQuestions);
  for (const move of commerceMoves) {
    if (actions.length >= 4) break;
    actions.push(nextMove(move));
  }

  return {
    score: Math.max(0, Math.min(100, score)),
    max: 100,
    evidenceTier: evidenceTierForScore(score),
    liveMetricCount: liveMetrics.length,
    responseCount,
    platformCount: producingPlatforms.length,
    replyNeeded: pending,
    pillars,
    actions: actions.slice(0, 4),
    digest
  };
}

export function isSparseEvidence({ liveMetricCount = 0, responseCount = 0 } = {}) {
  return Number(liveMetricCount) < 2 && Number(responseCount) < 3;
}

export function shouldUseDeepCueModel({ signalScore = 0, mode = "" } = {}) {
  return String(mode || "").toLowerCase() === "deep" || Number(signalScore) >= SIGNAL_SCORE_DEEP_THRESHOLD;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function commerceEvidenceSlice(digest = null) {
  if (!digest || typeof digest !== "object") return null;
  return {
    windowDays: digest.windowDays || 7,
    stores: (digest.stores || []).map(store => ({
      platform: store.platform || "",
      orders7d: store.orders7d || 0,
      revenue7d: store.revenue7d || 0,
      catalogOnly: Boolean(store.catalogOnly)
    })),
    topProducts: (digest.topProducts || []).map(item => ({
      platform: item.platform || "",
      name: item.name || "",
      units: item.units || 0,
      revenue: item.revenue || 0
    })),
    memberships: digest.memberships || {},
    observedAt: digest.observedAt || null
  };
}

function commerceCueMovesFromDigest(digest = null, audienceQuestions = []) {
  const top = Array.isArray(digest?.topProducts) ? digest.topProducts[0] : null;
  const moves = [];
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
        platform: "instagram"
      }
    });
  }
  const priceOrLink = (Array.isArray(audienceQuestions) ? audienceQuestions : [])
    .find(question => /\b(price|cost|link)\b/i.test(String(question || "")));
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

export function computeEvidenceHash({ profile = {}, liveMetrics = [], digest = {}, commerceDigest = null } = {}) {
  const payload = {
    profile: {
      business: String(profile.business || "").slice(0, 300),
      audience: String(profile.audience || "").slice(0, 1200),
      offer: String(profile.offer || "").slice(0, 1200),
      goal: String(profile.goal || "").slice(0, 300)
    },
    liveMetrics: liveTimestampedMetrics(liveMetrics).map(metric => ({
      label: metric.label,
      value: metric.value,
      source: metric.source,
      observedAt: metric.observedAt
    })),
    digest: {
      eventCount: digest.eventCount || 0,
      replyNeeded: digest.replyNeeded || 0,
      repeatedTerms: digest.repeatedTerms || [],
      audienceQuestions: digest.audienceQuestions || [],
      providerBreakdown: digest.providerBreakdown || {},
      snippets: digest.snippets || []
    },
    commerceDigest: commerceEvidenceSlice(commerceDigest)
  };
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

export function cachedBriefIsFresh(brief = {}, evidenceHash = "", now = Date.now()) {
  if (!brief || typeof brief !== "object") return false;
  if (!evidenceHash || brief.evidenceHash !== evidenceHash) return false;
  const generatedAt = Date.parse(brief.generatedAt || "");
  if (!Number.isFinite(generatedAt)) return false;
  return now - generatedAt < CUE_ENGINE_CACHE_TTL_MS;
}

export function retainServerOwnedAudienceIntelligence(incomingBrief, existingBrief) {
  if (existingBrief && typeof existingBrief === "object") return existingBrief;
  return incomingBrief && typeof incomingBrief === "object" ? null : null;
}

export function retainServerOwnedAnalytics(incomingAnalytics, existingAnalytics) {
  if (existingAnalytics && typeof existingAnalytics === "object") return existingAnalytics;
  return null;
}

export function publicAudienceIntelligence(brief = null) {
  if (!brief || typeof brief !== "object") return brief;
  const safe = { ...brief };
  delete safe.usageRecordId;
  return safe;
}

export function workspaceProfileFromModel(model = {}) {
  return {
    business: String(model.onboarding?.businessName || model.workspace?.name || "").slice(0, 300),
    audience: String(model.onboarding?.audience || "").slice(0, 1200),
    offer: String(model.onboarding?.offer || "").slice(0, 1200),
    goal: String(model.profile?.outcome || "").slice(0, 300)
  };
}

export function buildLocalCueEngineBrief({
  model = {},
  events = [],
  metrics = [],
  accounts = [],
  briefDate = "",
  extra = {}
} = {}) {
  const liveMetrics = liveTimestampedMetrics(metrics);
  const commerceDigest = model.commerceDigest && typeof model.commerceDigest === "object" ? model.commerceDigest : null;
  const signal = computeSignalScore({ accounts, metrics: liveMetrics, events, commerceDigest });
  const digest = signal.digest;
  const profile = workspaceProfileFromModel(model);
  const evidenceHash = computeEvidenceHash({ profile, liveMetrics, digest, commerceDigest });
  const strongestSignals = [];
  if (signal.responseCount) {
    strongestSignals.push({
      signal: `${signal.responseCount} audience response${signal.responseCount === 1 ? "" : "s"} observed in the last 7 days`,
      evidence: `${signal.platformCount || 1} platform${signal.platformCount === 1 ? "" : "s"} producing signal; ${signal.replyNeeded} response${signal.replyNeeded === 1 ? "" : "s"} currently need review.`
    });
  }
  if (digest.repeatedTerms.length) {
    strongestSignals.push({
      signal: `Repeated audience language: ${digest.repeatedTerms.map(item => `${item.term} (${item.count})`).join(", ")}`,
      evidence: "Terms are counted only from sanitized provider-returned response text and require at least two occurrences."
    });
  }
  if (digest.audienceQuestions.length) {
    strongestSignals.push({
      signal: `Audience questions: ${digest.audienceQuestions.slice(0, 3).join(" | ")}`,
      evidence: "Questions are sanitized snippets ending in ? or starting with how, what, when, where, price, cost, or link."
    });
  }
  if (liveMetrics.length) {
    strongestSignals.push({
      signal: `${liveMetrics.length} timestamped provider metric${liveMetrics.length === 1 ? "" : "s"} available`,
      evidence: liveMetrics.slice(0, 4).map(metric => `${metric.label}: ${metric.value} (${metric.source})`).join("; ")
    });
  }
  if (commerceDigest?.topProducts?.[0]?.name) {
    const top = commerceDigest.topProducts[0];
    strongestSignals.push({
      signal: `Top product ${top.name} drove $${Number(top.revenue || 0).toFixed(2)} this week`,
      evidence: "Commerce totals are aggregate store figures with product names sanitized and buyer identity omitted."
    });
  }
  if (!strongestSignals.length) {
    strongestSignals.push({
      signal: "Audience evidence is not established yet",
      evidence: "No recent provider responses or timestamped live audience metrics were available for this workspace."
    });
  }

  const confidence = signal.score >= 70 ? "high" : signal.score >= 35 ? "medium" : "low";
  return {
    headline: signal.responseCount ? "Your audience cue brief" : "Build the first audience signal",
    summary: signal.responseCount
      ? `${signal.responseCount} recent response${signal.responseCount === 1 ? " is" : "s are"} available. Signal Score ${signal.score}/100. ${digest.repeatedTerms.length ? `Repeated language points toward ${digest.repeatedTerms.map(item => item.term).join(", ")}.` : "There is not yet enough repeated language to call a durable theme."}`
      : `Social Cues has a Signal Score of ${signal.score}/100. Connect platforms, sync live metrics, and collect real audience replies before treating this as behavioral evidence.`,
    audienceMood: signal.responseCount >= 5 ? "Active, with sentiment intentionally unclassified until response analysis has stronger evidence" : "Not enough evidence",
    evidenceStatus: signal.evidenceTier === "live" ? "live" : signal.evidenceTier === "mixed" ? "mixed" : "limited",
    confidence,
    strongestSignals,
    risks: [
      ...(confidence === "low" ? ["Sparse evidence can make one comment or one metric look more important than it is."] : []),
      ...(signal.replyNeeded ? [`${signal.replyNeeded} response${signal.replyNeeded === 1 ? " is" : "s are"} still awaiting a decision.`] : [])
    ],
    nextMoves: signal.actions.slice(0, 3),
    generatedAt: new Date().toISOString(),
    briefDate: briefDate || new Date().toISOString().slice(0, 10),
    liveMetricCount: liveMetrics.length,
    responseCount: signal.responseCount,
    providerCount: signal.platformCount,
    signalScore: signal.score,
    signal,
    digest: {
      repeatedTerms: digest.repeatedTerms,
      audienceQuestions: digest.audienceQuestions,
      providerBreakdown: digest.providerBreakdown,
      replyNeeded: digest.replyNeeded,
      eventCount: digest.eventCount
    },
    evidenceHash,
    model: CUE_ENGINE_MODEL,
    estimatedCostMicroUsd: 0,
    cached: false,
    ...extra
  };
}

export function attachCueEngineFields(brief = {}, signal = {}, extras = {}) {
  return {
    ...brief,
    nextMoves: normalizeNextMoves(brief.nextMoves, signal.actions),
    signalScore: signal.score,
    signal,
    liveMetricCount: signal.liveMetricCount,
    responseCount: signal.responseCount,
    providerCount: signal.platformCount,
    ...extras
  };
}

export function normalizeNextMoves(moves = [], fallbackActions = []) {
  const source = Array.isArray(moves) && moves.length ? moves : fallbackActions;
  return source.slice(0, 3).map((item, index) => {
    const fallback = fallbackActions[index] || fallbackActions[0] || {};
    const actionType = CUE_ACTION_TYPES.includes(item?.actionType) ? item.actionType : (fallback.actionType || "compose_post");
    return nextMove({
      action: String(item?.action || fallback.action || "Take the next audience action").slice(0, 240),
      reason: String(item?.reason || fallback.reason || "This is the next measurable cue.").slice(0, 400),
      measure: String(item?.measure || fallback.measure || "Replies and live metrics after 24 hours").slice(0, 240),
      actionType,
      ctaLabel: String(item?.ctaLabel || fallback.ctaLabel || defaultCtaLabel(actionType)).slice(0, 80),
      prefill: item?.prefill || fallback.prefill || {}
    });
  });
}

function defaultCtaLabel(actionType) {
  if (actionType === "review_replies") return "Review replies";
  if (actionType === "setup_comment_to_dm") return "Set up Comment-to-DM";
  if (actionType === "connect_platform") return "Connect a platform";
  return "Draft this post";
}

export function cueEngineOpenaiInput({ profile = {}, liveMetrics = [], digest = {}, signal = {}, commerceDigest = null } = {}) {
  return {
    workspace: profile,
    signalScore: signal.score || 0,
    evidenceTier: signal.evidenceTier || "limited",
    pillars: signal.pillars || {},
    evidence: {
      liveMetricCount: liveMetrics.length,
      metrics: liveTimestampedMetrics(liveMetrics).slice(0, 40),
      audienceDigest: {
        eventCount: digest.eventCount || 0,
        replyNeeded: digest.replyNeeded || 0,
        repeatedTerms: digest.repeatedTerms || [],
        audienceQuestions: digest.audienceQuestions || [],
        providerBreakdown: digest.providerBreakdown || {},
        snippets: (digest.snippets || []).slice(0, 8)
      },
      commerceDigest: commerceEvidenceSlice(commerceDigest)
    }
  };
}
