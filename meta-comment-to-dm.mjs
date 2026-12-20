// Native Meta / Instagram Comment-to-DM (Private Replies) engine.
// Pure matching, window, payload, and rate-guard helpers. Graph API I/O stays in server.mjs.

import { createHmac, timingSafeEqual } from "node:crypto";

export const COMMENT_TO_DM_PLATFORM_ID = "comment_to_dm";
export const COMMENT_TO_DM_LEGACY_PLATFORM_ID = "manychat";
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const COMMENT_TO_DM_HOURLY_SEND_LIMIT = 20;
export const COMMENT_TO_DM_DAILY_SEND_LIMIT = 50;
export const COMMENT_TO_DM_PROCESSED_LIMIT = 2000;
export const COMMENT_TO_DM_RULE_LIMIT = 50;

const MATCH_MODES = new Set(["contains", "exact"]);
const RULE_STATUSES = new Set(["active", "paused"]);
const TARGET_PLATFORMS = new Set(["facebook", "instagram"]);

export function emptyCommentToDmRuntime() {
  return {
    processedCommentIds: [],
    hourly: { windowStartedAt: null, used: 0 },
    daily: { windowStartedAt: null, used: 0 },
    lastDispatchAt: null,
    lastDispatchCommentId: "",
    lastError: ""
  };
}

export function normalizeLegacyManychatWorkspace(model = {}) {
  if (!model || typeof model !== "object") return model;
  const integrations = model.integrations && typeof model.integrations === "object" ? model.integrations : null;
  if (integrations && (integrations.manychat || integrations.manychatProfile)) {
    model.integrations = {
      ...integrations,
      comment_to_dm: integrations.comment_to_dm || "Native Meta / Instagram Comment-to-DM replaced ManyChat",
      manychat: integrations.manychat || "Legacy ManyChat record retained for compatibility"
    };
  }
  if (Array.isArray(model.connectedAccounts)) {
    for (const account of model.connectedAccounts) {
      if (!account || typeof account !== "object") continue;
      if (account.platform === "manychat" || account.platform === "manychat_profile") {
        account.legacyProvider = account.legacyProvider || "manychat";
        account.replacedBy = COMMENT_TO_DM_PLATFORM_ID;
      }
    }
  }
  if (!Array.isArray(model.commentToDmRules)) model.commentToDmRules = [];
  if (!model.commentToDmRuntime || typeof model.commentToDmRuntime !== "object") {
    model.commentToDmRuntime = emptyCommentToDmRuntime();
  }
  return model;
}

export function sanitizeCommentToDmRule(input = {}, existing = null) {
  const now = new Date().toISOString();
  const keywords = [...new Set(
    (Array.isArray(input.keywords) ? input.keywords : String(input.keywords || input.keyword || "").split(","))
      .map(value => String(value || "").trim())
      .filter(Boolean)
      .map(value => value.slice(0, 80))
  )].slice(0, 20);
  const matchMode = MATCH_MODES.has(String(input.matchMode || "").toLowerCase())
    ? String(input.matchMode).toLowerCase()
    : (existing?.matchMode || "contains");
  const status = RULE_STATUSES.has(String(input.status || "").toLowerCase())
    ? String(input.status).toLowerCase()
    : (input.active === false || input.paused === true ? "paused" : (existing?.status || "active"));
  const targetPlatform = TARGET_PLATFORMS.has(String(input.targetPlatform || input.platform || "").toLowerCase())
    ? String(input.targetPlatform || input.platform).toLowerCase()
    : (existing?.targetPlatform || "instagram");
  const dmTemplate = String(input.dmTemplate || input.dmReplyTemplate || input.replyTemplate || existing?.dmTemplate || "").trim().slice(0, 1000);
  const publicReply = String(input.publicReply || input.publicCommentReply || existing?.publicReply || "").trim().slice(0, 500);
  const targetAccountId = String(input.targetAccountId || input.pageId || input.igUserId || existing?.targetAccountId || "").trim().slice(0, 64);
  const name = String(input.name || existing?.name || keywords[0] || "Comment to DM").trim().slice(0, 80);
  if (!keywords.length) {
    const error = new Error("Add at least one trigger keyword.");
    error.status = 400;
    throw error;
  }
  if (!dmTemplate) {
    const error = new Error("Add a DM reply template.");
    error.status = 400;
    throw error;
  }
  return {
    id: String(existing?.id || input.id || `ctd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`),
    name,
    keywords,
    matchMode,
    dmTemplate,
    publicReply,
    status,
    targetPlatform,
    targetAccountId,
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
}

export function publicCommentToDmRule(rule = {}) {
  return {
    id: rule.id,
    name: rule.name,
    keywords: Array.isArray(rule.keywords) ? rule.keywords : [],
    matchMode: rule.matchMode || "contains",
    dmTemplate: rule.dmTemplate || "",
    publicReply: rule.publicReply || "",
    status: rule.status === "paused" ? "paused" : "active",
    targetPlatform: rule.targetPlatform || "instagram",
    targetAccountId: rule.targetAccountId || "",
    createdAt: rule.createdAt || null,
    updatedAt: rule.updatedAt || null
  };
}

export function publicCommentToDmRuntime(runtime = {}) {
  const safe = runtime && typeof runtime === "object" ? runtime : emptyCommentToDmRuntime();
  return {
    processedCommentCount: Array.isArray(safe.processedCommentIds) ? safe.processedCommentIds.length : 0,
    hourlyUsed: Number(safe.hourly?.used || 0),
    dailyUsed: Number(safe.daily?.used || 0),
    hourlyLimit: COMMENT_TO_DM_HOURLY_SEND_LIMIT,
    dailyLimit: COMMENT_TO_DM_DAILY_SEND_LIMIT,
    lastDispatchAt: safe.lastDispatchAt || null,
    lastError: safe.lastError || ""
  };
}

export function keywordMatches(commentText = "", rule = {}) {
  const haystack = String(commentText || "");
  const keywords = Array.isArray(rule.keywords) ? rule.keywords : [];
  if (!keywords.length) return false;
  const mode = rule.matchMode === "exact" ? "exact" : "contains";
  const normalizedHaystack = haystack.trim().toLowerCase();
  return keywords.some(keyword => {
    const needle = String(keyword || "").trim().toLowerCase();
    if (!needle) return false;
    return mode === "exact" ? normalizedHaystack === needle : normalizedHaystack.includes(needle);
  });
}

export function renderCommentToDmTemplate(template = "", comment = {}) {
  return String(template || "")
    .replaceAll("{{username}}", String(comment.username || comment.fromName || "there"))
    .replaceAll("{{comment}}", String(comment.text || ""))
    .slice(0, 1000);
}

export function commentWithinPrivateReplyWindow(comment = {}, now = Date.now()) {
  const createdAt = Date.parse(comment.createdAt || comment.created_time || "");
  if (!Number.isFinite(createdAt)) return true;
  return now - createdAt <= PRIVATE_REPLY_WINDOW_MS && createdAt - now <= 5 * 60 * 1000;
}

export function extractCommentEvents(payload = {}) {
  const objectType = String(payload.object || "").toLowerCase();
  const events = [];
  for (const entry of Array.isArray(payload.entry) ? payload.entry : []) {
    const targetAccountId = String(entry?.id || "");
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const field = String(change?.field || "").toLowerCase();
      const value = change?.value && typeof change.value === "object" ? change.value : {};
      if (field === "comments" || field === "live_comments") {
        const commentId = String(value.id || value.comment_id || "");
        if (!commentId) continue;
        events.push({
          source: field,
          platform: objectType === "page" ? "facebook" : "instagram",
          targetAccountId,
          commentId,
          text: String(value.text || value.message || ""),
          createdAt: value.created_time || value.timestamp || (entry.time ? new Date(Number(entry.time) * 1000).toISOString() : ""),
          fromId: String(value.from?.id || value.from_id || ""),
          username: String(value.from?.username || value.from?.name || ""),
          mediaId: String(value.media?.id || value.media_id || ""),
          live: field === "live_comments"
        });
        continue;
      }
      if (field === "feed" && String(value.item || "").toLowerCase() === "comment" && String(value.verb || "add").toLowerCase() === "add") {
        const commentId = String(value.comment_id || value.id || "");
        if (!commentId) continue;
        const createdRaw = value.created_time;
        const createdAt = createdRaw
          ? new Date(Number(createdRaw) * (String(createdRaw).length > 12 ? 1 : 1000)).toISOString()
          : "";
        events.push({
          source: "feed",
          platform: "facebook",
          targetAccountId,
          commentId,
          text: String(value.message || value.text || ""),
          createdAt,
          fromId: String(value.from?.id || ""),
          username: String(value.from?.name || ""),
          mediaId: String(value.post_id || ""),
          live: false
        });
      }
    }
  }
  return events;
}

export function ruleMatchesComment(rule = {}, comment = {}) {
  if (!rule || rule.status === "paused") return false;
  if (rule.targetPlatform && comment.platform && rule.targetPlatform !== comment.platform) return false;
  if (rule.targetAccountId && comment.targetAccountId && String(rule.targetAccountId) !== String(comment.targetAccountId)) return false;
  if (comment.fromId && comment.targetAccountId && String(comment.fromId) === String(comment.targetAccountId)) return false;
  return keywordMatches(comment.text, rule);
}

export function findMatchingCommentToDmRule(rules = [], comment = {}) {
  return (Array.isArray(rules) ? rules : []).find(rule => ruleMatchesComment(rule, comment)) || null;
}

export function commentToDmGraphHostForAccount(account = {}, comment = {}) {
  if (account?.oauthProvider === "instagram") return "instagram";
  if (account?.oauthProvider === "meta") return "facebook";
  return comment.platform === "instagram" ? "instagram" : "facebook";
}

export function commentToDmActorId(account = {}, comment = {}) {
  if (account?.oauthProvider === "instagram") {
    return String(
      account.profile?.instagramProfessionalId
      || account.profile?.userId
      || account.profile?.user_id
      || account.instagramUserId
      || comment.targetAccountId
      || account.providerAccountId
      || "me"
    );
  }
  return String(comment.targetAccountId || account.providerAccountId || account.instagramUserId || "");
}

export function buildPrivateReplyRequest(comment = {}, messageText = "", account = {}) {
  const platform = comment.platform === "facebook" ? "facebook" : "instagram";
  const actorId = commentToDmActorId(account, comment) || String(comment.targetAccountId || "");
  return {
    platform,
    host: commentToDmGraphHostForAccount(account, comment),
    pathname: `/${actorId}/messages`,
    method: "POST",
    body: {
      recipient: { comment_id: String(comment.commentId || "") },
      message: { text: String(messageText || "").slice(0, 1000) }
    }
  };
}

export function buildPublicCommentReplyRequest(comment = {}, messageText = "", account = {}) {
  return {
    platform: comment.platform === "facebook" ? "facebook" : "instagram",
    host: commentToDmGraphHostForAccount(account, comment),
    pathname: `/${comment.commentId}/replies`,
    method: "POST",
    body: { message: String(messageText || "").slice(0, 500) }
  };
}

function windowState(bucket = {}, windowMs, now) {
  const started = Date.parse(bucket.windowStartedAt || "");
  if (!Number.isFinite(started) || now - started >= windowMs) {
    return { windowStartedAt: new Date(now).toISOString(), used: 0 };
  }
  return { windowStartedAt: bucket.windowStartedAt, used: Number(bucket.used || 0) };
}

export function evaluateCommentToDmRateGuard(runtime = {}, now = Date.now()) {
  const current = runtime && typeof runtime === "object" ? runtime : emptyCommentToDmRuntime();
  const hourly = windowState(current.hourly, 60 * 60 * 1000, now);
  const daily = windowState(current.daily, 24 * 60 * 60 * 1000, now);
  if (hourly.used >= COMMENT_TO_DM_HOURLY_SEND_LIMIT) {
    return { ok: false, reason: "hourly-rate-guard", hourly, daily };
  }
  if (daily.used >= COMMENT_TO_DM_DAILY_SEND_LIMIT) {
    return { ok: false, reason: "daily-rate-guard", hourly, daily };
  }
  return { ok: true, hourly, daily };
}

export function recordCommentToDmDispatch(runtime = {}, commentId = "", now = Date.now()) {
  const next = {
    ...emptyCommentToDmRuntime(),
    ...(runtime && typeof runtime === "object" ? runtime : {})
  };
  const guard = evaluateCommentToDmRateGuard(next, now);
  next.hourly = { windowStartedAt: guard.hourly.windowStartedAt, used: guard.hourly.used + 1 };
  next.daily = { windowStartedAt: guard.daily.windowStartedAt, used: guard.daily.used + 1 };
  const processed = Array.isArray(next.processedCommentIds) ? next.processedCommentIds.filter(Boolean) : [];
  if (commentId && !processed.includes(commentId)) processed.unshift(commentId);
  next.processedCommentIds = processed.slice(0, COMMENT_TO_DM_PROCESSED_LIMIT);
  next.lastDispatchAt = new Date(now).toISOString();
  next.lastDispatchCommentId = String(commentId || "");
  next.lastError = "";
  return next;
}

export function commentAlreadyProcessed(runtime = {}, commentId = "") {
  const processed = Array.isArray(runtime?.processedCommentIds) ? runtime.processedCommentIds : [];
  return Boolean(commentId) && processed.includes(String(commentId));
}

export function retainServerOwnedCommentToDmRuntime(incomingRuntime, existingRuntime) {
  if (existingRuntime && typeof existingRuntime === "object") return JSON.parse(JSON.stringify(existingRuntime));
  return emptyCommentToDmRuntime();
}

export function mergeCommentToDmRulesFromClient(incomingRules, existingRules) {
  if (!Array.isArray(incomingRules)) return Array.isArray(existingRules) ? existingRules : [];
  return incomingRules.slice(0, COMMENT_TO_DM_RULE_LIMIT).map(rule => {
    const existing = (existingRules || []).find(item => item.id && item.id === rule?.id) || null;
    try {
      return sanitizeCommentToDmRule(rule, existing);
    } catch {
      return existing;
    }
  }).filter(Boolean);
}

export function previewCommentToDmRule(ruleInput = {}, commentInput = {}) {
  const rule = sanitizeCommentToDmRule(ruleInput, ruleInput.id ? ruleInput : null);
  const comment = {
    platform: commentInput.platform || rule.targetPlatform,
    targetAccountId: commentInput.targetAccountId || rule.targetAccountId || "preview-account",
    commentId: commentInput.commentId || "preview-comment",
    text: String(commentInput.text || commentInput.comment || ""),
    createdAt: commentInput.createdAt || new Date().toISOString(),
    fromId: commentInput.fromId || "preview-commenter",
    username: commentInput.username || "preview_user"
  };
  const matched = ruleMatchesComment({ ...rule, status: "active" }, comment);
  const withinWindow = commentWithinPrivateReplyWindow(comment);
  const message = renderCommentToDmTemplate(rule.dmTemplate, comment);
  return {
    matched,
    withinWindow,
    rule: publicCommentToDmRule(rule),
    comment,
    privateReply: matched && withinWindow ? buildPrivateReplyRequest(comment, message) : null,
    publicReply: matched && rule.publicReply ? buildPublicCommentReplyRequest(comment, renderCommentToDmTemplate(rule.publicReply, comment)) : null
  };
}

export function verifyMetaHubSignature(rawBody = "", headerValue = "", secrets = []) {
  const presented = String(headerValue || "").replace(/^sha256=/i, "").trim().toLowerCase();
  if (!presented) return { ok: false, reason: "missing" };
  const candidates = [...new Set((secrets || []).map(value => String(value || "").trim()).filter(Boolean))];
  if (!candidates.length) return { ok: false, reason: "unconfigured" };
  const presentedBuffer = Buffer.from(presented, "utf8");
  for (const secret of candidates) {
    const expected = createHmac("sha256", secret).update(String(rawBody || ""), "utf8").digest("hex");
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (presentedBuffer.length === expectedBuffer.length && timingSafeEqual(presentedBuffer, expectedBuffer)) {
      return { ok: true, reason: "verified" };
    }
  }
  return { ok: false, reason: "invalid" };
}

export function commentToDmReadinessPayload({ model = {}, metaReady = false, instagramReady = false } = {}) {
  normalizeLegacyManychatWorkspace(model);
  const rules = Array.isArray(model.commentToDmRules) ? model.commentToDmRules.map(publicCommentToDmRule) : [];
  const activeRules = rules.filter(rule => rule.status === "active");
  return {
    ok: true,
    ready: Boolean((metaReady || instagramReady) && activeRules.length),
    configured: true,
    provider: COMMENT_TO_DM_PLATFORM_ID,
    replaced: COMMENT_TO_DM_LEGACY_PLATFORM_ID,
    connectionModel: "Uses the existing Meta and Instagram Login OAuth connections. No ManyChat API key is required.",
    privateRepliesWindowDays: 7,
    webhookFields: ["comments", "live_comments"],
    routes: [
      "/api/comment-to-dm/readiness",
      "/api/comment-to-dm/rules",
      "/api/comment-to-dm/preview",
      "/api/comment-to-dm/send",
      "/api/meta/webhook"
    ],
    rules,
    runtime: publicCommentToDmRuntime(model.commentToDmRuntime),
    isolation: {
      key: "workspace_id + comment_id + server-owned rate guard",
      crossCustomerSharing: false,
      browserCannotResetRateGuards: true
    },
    nextAction: metaReady || instagramReady
      ? "Create a keyword rule, preview it, then keep the Meta webhook subscribed to comments and live_comments."
      : "Connect Facebook Page or Instagram Login from Accounts, then add a Comment-to-DM rule."
  };
}
