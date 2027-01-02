import {
  HEYGEN_API_BASE,
  HEYGEN_CAPABILITY_DEFINITIONS,
  heyGenRestCapabilities
} from "./heygen-integration.mjs";

const defaultTimeoutMs = 20_000;
const defaultMaxResponseBytes = 512 * 1024;
const allowedMediaHosts = Object.freeze([
  "heygen.com",
  "heygen.ai",
  "files.heygen.ai",
  "files.heygen.com",
  "resource.heygen.ai",
  "resource.heygen.com"
]);

export class HeyGenApiError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "HeyGenApiError";
    this.code = code;
    this.status = status;
  }
}

function apiError(code, message, status = 400) {
  return new HeyGenApiError(code, message, status);
}

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function validIdentifier(value, max = 500) {
  const candidate = String(value ?? "");
  return candidate.length > 0 && candidate.length <= max && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(candidate);
}

function hostAllowed(hostname = "") {
  const host = String(hostname).toLowerCase();
  return allowedMediaHosts.some(allowed => host === allowed || host.endsWith(`.${allowed}`));
}

export function safeHeyGenUrl(value = "") {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    if (!hostAllowed(url.hostname)) return null;
    if (url.href.length > 2000) return null;
    return url.href;
  } catch {
    return null;
  }
}

function nestedValue(value, depth = 0) {
  if (depth > 4) throw apiError("api_arguments_invalid", "HeyGen media arguments are nested too deeply.");
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    if (typeof value === "string" && value.length > 8192) {
      throw apiError("api_arguments_invalid", "HeyGen media arguments include an oversized value.");
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 20) throw apiError("api_arguments_invalid", "HeyGen media arguments include too many items.");
    return value.map(item => nestedValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length > 20) throw apiError("api_arguments_invalid", "HeyGen media arguments include too many fields.");
    return Object.fromEntries(keys.map(key => [cleanText(key, 80), nestedValue(value[key], depth + 1)]));
  }
  throw apiError("api_arguments_invalid", "HeyGen media arguments include an unsupported value.");
}

function sourceVideo(args = {}) {
  if (args.video && typeof args.video === "object") return nestedValue(args.video);
  if (args.heygenAssetId) return { type: "asset_id", asset_id: String(args.heygenAssetId) };
  if (args.sourceUrl) {
    const url = safeHeyGenUrl(args.sourceUrl) || (/^https:\/\//i.test(String(args.sourceUrl)) ? String(args.sourceUrl) : "");
    if (!url || !/^https:\/\//i.test(url)) throw apiError("api_arguments_invalid", "HeyGen source video URL must be HTTPS.");
    return { type: "url", url };
  }
  if (args.sourceAssetId && validIdentifier(args.sourceAssetId)) {
    return { type: "asset_id", asset_id: String(args.sourceAssetId) };
  }
  return null;
}

function sourceAudio(args = {}) {
  if (args.audio && typeof args.audio === "object") return nestedValue(args.audio);
  if (args.audioUrl) {
    if (!/^https:\/\//i.test(String(args.audioUrl))) throw apiError("api_arguments_invalid", "HeyGen audio URL must be HTTPS.");
    return { type: "url", url: String(args.audioUrl) };
  }
  if (args.audioAssetId && validIdentifier(args.audioAssetId)) {
    return { type: "asset_id", asset_id: String(args.audioAssetId) };
  }
  return null;
}

function payloadData(payload) {
  if (payload?.data && typeof payload.data === "object") return payload.data;
  return payload && typeof payload === "object" ? payload : {};
}

function normalizedStatus(value = "") {
  const status = cleanText(value, 80).toLowerCase().replace(/[\s-]+/g, "_");
  if (["complete", "completed", "succeeded", "success", "ready"].includes(status)) return "completed";
  if (["failed", "error", "cancelled", "canceled"].includes(status)) return "failed";
  return "processing";
}

export function normalizeHeyGenIdentity(result) {
  const payload = payloadData(result);
  const accountId = cleanText(payload.username || payload.id || payload.user_id || payload.email, 500);
  if (!validIdentifier(accountId.replace(/@/g, "_"))) {
    throw apiError("api_identity_unverified", "HeyGen did not return a stable current-user identity.", 502);
  }
  const remaining = Number(
    payload.wallet?.remaining_balance
    ?? payload.subscription?.credits
    ?? payload.credits?.remaining
    ?? payload.remaining_balance
  );
  const credits = Number.isFinite(remaining)
    ? { available: remaining > 0, remaining }
    : { available: null, remaining: null };
  const displayName = cleanText(
    [payload.first_name, payload.last_name].filter(Boolean).join(" ") || payload.username || "HeyGen account",
    200
  );
  return Object.freeze({
    accountId: accountId.replace(/@/g, "_"),
    displayName,
    plan: cleanText(payload.subscription?.plan || payload.billing_type || payload.plan || "", 120),
    credits: Object.freeze(credits)
  });
}

function normalizeClips(clips = []) {
  if (!Array.isArray(clips)) return [];
  return clips.slice(0, 20).map(clip => Object.freeze({
    id: validIdentifier(clip?.id) ? clip.id : null,
    status: normalizedStatus(clip?.status),
    title: cleanText(clip?.title || "", 200),
    durationSeconds: Number.isFinite(Number(clip?.duration_seconds)) ? Number(clip.duration_seconds) : null,
    viralityScore: Number.isFinite(Number(clip?.virality_score)) ? Number(clip.virality_score) : null,
    aspectRatio: cleanText(clip?.aspect_ratio || "", 40) || null,
    previewUrl: safeHeyGenUrl(clip?.video_url || clip?.thumbnail_url || ""),
    thumbnailUrl: safeHeyGenUrl(clip?.thumbnail_url || "")
  }));
}

export function normalizeHeyGenApiResult(result, { action = "" } = {}) {
  const payload = payloadData(result);
  const clips = normalizeClips(payload.clips);
  const firstClip = clips.find(clip => clip.previewUrl) || clips[0] || null;
  const status = normalizedStatus(payload.status || payload.state);
  const providerJobId = cleanText(
    payload.ai_clipping_id || payload.video_id || payload.video_translation_id || payload.lipsync_id
    || payload.filler_word_removal_id || payload.id || payload.job_id,
    500
  );
  const sessionId = cleanText(payload.session_id, 500);
  const resourceId = cleanText(payload.video_id || payload.asset_id || payload.id || firstClip?.id, 500);
  const previewUrl = safeHeyGenUrl(payload.video_url || payload.preview_url || payload.url || firstClip?.previewUrl || "");
  return Object.freeze({
    status: action === "upload_asset" && payload.asset_id ? "completed" : status,
    providerJobId: validIdentifier(providerJobId) ? providerJobId : null,
    sessionId: validIdentifier(sessionId) ? sessionId : null,
    resourceId: validIdentifier(resourceId) ? resourceId : (payload.asset_id && validIdentifier(payload.asset_id) ? payload.asset_id : null),
    previewUrl,
    title: cleanText(payload.title || firstClip?.title || "", 200),
    message: cleanText(payload.failure_message || payload.message || "", 500),
    progress: Number.isFinite(Number(payload.progress)) ? Number(payload.progress) : null,
    clips,
    viralityScore: firstClip?.viralityScore ?? null
  });
}

async function boundedBody(response, maxResponseBytes) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxResponseBytes) throw apiError("api_response_too_large", "HeyGen returned an oversized response.", 502);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxResponseBytes) {
    throw apiError("api_response_too_large", "HeyGen returned an oversized response.", 502);
  }
  return body;
}

export function createHeyGenApiClient({
  accessToken,
  fetchImpl = globalThis.fetch,
  endpoint = HEYGEN_API_BASE,
  timeoutMs = defaultTimeoutMs,
  maxResponseBytes = defaultMaxResponseBytes
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  if (String(endpoint).replace(/\/$/, "") !== HEYGEN_API_BASE) {
    throw apiError("api_endpoint_invalid", "HeyGen REST API must use the approved fixed endpoint.");
  }
  if (!cleanText(accessToken, 8192)) throw apiError("api_not_authenticated", "Connect HeyGen before using video tools.", 401);
  const timeout = Math.max(250, Math.min(Number(timeoutMs) || defaultTimeoutMs, 60_000));
  const responseLimit = Math.max(1024, Math.min(Number(maxResponseBytes) || defaultMaxResponseBytes, 2 * 1024 * 1024));

  async function request(method, pathname, { body = undefined, idempotencyKey = "", query = null, multipart = null } = {}) {
    const url = new URL(pathname, `${HEYGEN_API_BASE}/`);
    if (url.origin !== new URL(HEYGEN_API_BASE).origin) {
      throw apiError("api_endpoint_invalid", "HeyGen REST API must use the approved fixed endpoint.");
    }
    if (query && typeof query === "object") {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let response;
    try {
      const headers = {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`
      };
      if (idempotencyKey) headers["Idempotency-Key"] = cleanText(idempotencyKey, 200);
      let payload;
      if (multipart) {
        payload = multipart;
      } else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
      }
      response = await fetchImpl(url.href, {
        method,
        headers,
        body: payload,
        redirect: "error",
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === "AbortError") throw apiError("api_timeout", "HeyGen REST API timed out.", 504);
      throw apiError("api_unavailable", "HeyGen REST API is unavailable.", 503);
    } finally {
      clearTimeout(timer);
    }
    const text = await boundedBody(response, responseLimit);
    let parsed = {};
    if (text.trim()) {
      try { parsed = JSON.parse(text); }
      catch { throw apiError("api_response_invalid", "HeyGen returned an invalid response.", 502); }
    }
    if (response.status === 401) throw apiError("api_not_authenticated", "Reconnect HeyGen before using video tools.", 401);
    if (!response.ok) {
      const code = cleanText(parsed?.error?.code || "api_request_failed", 80);
      const upgrade = /plan_upgrade_required/i.test(`${code} ${parsed?.error?.message || ""}`);
      throw apiError(upgrade ? "plan_upgrade_required" : code || "api_request_failed", "HeyGen could not complete the requested operation.", upgrade ? 402 : 502);
    }
    return parsed;
  }

  function requireArgs(action, args = {}) {
    const definition = HEYGEN_CAPABILITY_DEFINITIONS[action];
    if (!definition) throw apiError("api_action_unsupported", "That HeyGen media action is not supported.");
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw apiError("api_arguments_invalid", "HeyGen media arguments must be an object.");
    }
    const suppliedKeys = Object.keys(args).filter(key => args[key] !== undefined && args[key] !== null && args[key] !== "");
    if (suppliedKeys.length > 16 || suppliedKeys.some(key => !definition.allowedArguments.includes(key))) {
      throw apiError("api_arguments_invalid", "HeyGen media arguments include an unsupported field.");
    }
    return nestedValue(args);
  }

  async function getCurrentUser() {
    const result = await request("GET", "/v3/users/me");
    return { identity: normalizeHeyGenIdentity(result), tools: heyGenRestCapabilities() };
  }

  async function listVoices(args = {}) {
    return request("GET", "/v3/voices", { query: args.locale ? { language: args.locale } : null });
  }

  async function listBrandResources() {
    const [kits, glossaries] = await Promise.all([
      request("GET", "/v3/brand-kits"),
      request("GET", "/v3/brand-glossaries")
    ]);
    return { kits: payloadData(kits), glossaries: payloadData(glossaries) };
  }

  async function uploadAsset(args = {}, operationId = "") {
    if (args.contentBase64) {
      const bytes = Buffer.from(String(args.contentBase64), "base64");
      if (!bytes.length || bytes.length > 32 * 1024 * 1024) {
        throw apiError("api_arguments_invalid", "HeyGen asset upload is outside the allowed size.");
      }
      const form = new FormData();
      form.set("file", new Blob([bytes], { type: cleanText(args.mediaType || "application/octet-stream", 120) }), cleanText(args.fileName || "source.bin", 180));
      return request("POST", "/v3/assets", { multipart: form, idempotencyKey: operationId });
    }
    if (args.sourceUrl) {
      if (!/^https:\/\//i.test(String(args.sourceUrl))) throw apiError("api_arguments_invalid", "HeyGen asset URL must be HTTPS.");
      return { data: { asset_id: null, url: String(args.sourceUrl), status: "completed" } };
    }
    throw apiError("api_required_argument_missing", "HeyGen asset upload requires a file or HTTPS source URL.", 422);
  }

  async function pollStatus(args = {}) {
    const sourceAction = cleanText(args.sourceAction || "", 80);
    const jobId = cleanText(args.providerJobId || "", 500);
    const sessionId = cleanText(args.sessionId || "", 500);
    if (sourceAction === "ai_clipping" && validIdentifier(jobId)) {
      return request("GET", `/v3/ai-clipping/${encodeURIComponent(jobId)}`);
    }
    if (sourceAction === "translate_video" && validIdentifier(jobId)) {
      return request("GET", `/v3/video-translations/${encodeURIComponent(jobId)}`);
    }
    if (sourceAction === "replace_audio" && validIdentifier(jobId)) {
      return request("GET", `/v3/lipsyncs/${encodeURIComponent(jobId)}`);
    }
    if (sourceAction === "remove_fillers" && validIdentifier(jobId)) {
      return request("GET", `/v3/filler-word-removals/${encodeURIComponent(jobId)}`);
    }
    if ((sourceAction === "prompt_to_video" || sourceAction === "revise_video" || sourceAction === "create_variant") && validIdentifier(sessionId)) {
      const session = await request("GET", `/v3/video-agents/${encodeURIComponent(sessionId)}`);
      const videoId = payloadData(session).video_id;
      if (videoId && validIdentifier(videoId)) return request("GET", `/v3/videos/${encodeURIComponent(videoId)}`);
      return session;
    }
    if (validIdentifier(jobId)) return request("GET", `/v3/videos/${encodeURIComponent(jobId)}`);
    if (validIdentifier(sessionId)) return request("GET", `/v3/video-agents/${encodeURIComponent(sessionId)}`);
    throw apiError("api_required_argument_missing", "HeyGen job status requires a provider job or session id.", 422);
  }

  async function callAction(action, args = {}) {
    if (action === "current_user") {
      const current = await getCurrentUser();
      return {
        outcome: { status: "completed", providerJobId: current.identity.accountId, message: current.identity.displayName },
        capability: { id: "current_user", toolName: HEYGEN_CAPABILITY_DEFINITIONS.current_user.toolName }
      };
    }
    const normalized = requireArgs(action, args);
    const operationId = cleanText(args.operationId || "", 200);
    let result;
    if (action === "prompt_to_video") {
      if (!cleanText(normalized.prompt, 10000)) throw apiError("api_required_argument_missing", "HeyGen requires a prompt.", 422);
      result = await request("POST", "/v3/video-agents", {
        idempotencyKey: operationId,
        body: {
          prompt: normalized.prompt,
          brand_kit_id: normalized.brandKitId || undefined,
          brand_glossary_id: normalized.glossaryId || undefined,
          avatar_id: normalized.avatarId || undefined,
          voice_id: normalized.voiceId || undefined,
          orientation: normalized.orientation || undefined,
          files: normalized.files || undefined
        }
      });
    } else if (action === "revise_video" || action === "create_variant") {
      if (!validIdentifier(normalized.sessionId)) throw apiError("api_required_argument_missing", "HeyGen requires a session id.", 422);
      result = await request("POST", `/v3/video-agents/${encodeURIComponent(normalized.sessionId)}`, {
        idempotencyKey: operationId,
        body: {
          message: normalized.prompt || undefined,
          edit_plan: normalized.editPlan || undefined
        }
      });
    } else if (action === "session_resources") {
      if (!validIdentifier(normalized.sessionId)) throw apiError("api_required_argument_missing", "HeyGen requires a session id.", 422);
      result = normalized.sourceAssetId
        ? await request("GET", `/v3/video-agents/${encodeURIComponent(normalized.sessionId)}/resources/${encodeURIComponent(normalized.sourceAssetId)}`)
        : await request("GET", `/v3/video-agents/${encodeURIComponent(normalized.sessionId)}`);
    } else if (action === "avatar_video") {
      const script = cleanText(normalized.script || normalized.prompt, 10000);
      if (normalized.imageAssetId) {
        result = await request("POST", "/v3/videos", {
          idempotencyKey: operationId,
          body: {
            type: "image",
            image_asset_id: normalized.imageAssetId,
            script: script || undefined,
            voice_id: normalized.voiceId || undefined,
            title: normalized.title || undefined
          }
        });
      } else {
        if (!validIdentifier(normalized.avatarId)) throw apiError("api_required_argument_missing", "HeyGen requires an avatar or image asset.", 422);
        result = await request("POST", "/v3/videos", {
          idempotencyKey: operationId,
          body: {
            type: "avatar",
            avatar_id: normalized.avatarId,
            script: script || undefined,
            voice_id: normalized.voiceId || undefined,
            title: normalized.title || undefined,
            audio_asset_id: normalized.audioAssetId || undefined,
            engine: normalized.engine || undefined
          }
        });
      }
    } else if (action === "template_video") {
      if (!validIdentifier(normalized.templateId)) throw apiError("api_required_argument_missing", "HeyGen requires a template id.", 422);
      result = await request("POST", `/v3/templates/${encodeURIComponent(normalized.templateId)}`, {
        idempotencyKey: operationId,
        body: {
          title: normalized.title || undefined,
          variables: normalized.variables || (normalized.prompt ? { script: { type: "text", text: normalized.prompt } } : undefined)
        }
      });
    } else if (action === "list_voices") {
      result = await listVoices(normalized);
    } else if (action === "brand_resources") {
      result = await listBrandResources();
    } else if (action === "replace_audio") {
      const video = sourceVideo(normalized);
      const audio = sourceAudio(normalized);
      if (!video || !audio) throw apiError("api_required_argument_missing", "HeyGen lip-sync requires a source video and replacement audio.", 422);
      result = await request("POST", "/v3/lipsyncs", {
        idempotencyKey: operationId,
        body: { video, audio, title: normalized.title || undefined }
      });
    } else if (action === "translate_video") {
      const video = sourceVideo(normalized);
      const languages = Array.isArray(normalized.outputLanguages)
        ? normalized.outputLanguages.map(value => cleanText(value, 80)).filter(Boolean)
        : (normalized.locale ? [cleanText(normalized.locale, 80)] : []);
      if (!video || !languages.length) throw apiError("api_required_argument_missing", "HeyGen translation requires a source video and output languages.", 422);
      result = await request("POST", "/v3/video-translations", {
        idempotencyKey: operationId,
        body: {
          video,
          output_languages: languages,
          brand_glossary_id: normalized.glossaryId || undefined,
          title: normalized.title || undefined
        }
      });
    } else if (action === "remove_fillers") {
      const video = sourceVideo(normalized);
      if (!video) throw apiError("api_required_argument_missing", "HeyGen filler-word removal requires a source video.", 422);
      result = await request("POST", "/v3/filler-word-removals", {
        idempotencyKey: operationId,
        body: { video, title: normalized.title || undefined }
      });
    } else if (action === "upload_asset") {
      result = await uploadAsset(normalized, operationId);
    } else if (action === "ai_clipping") {
      const video = sourceVideo(normalized);
      if (!video) throw apiError("api_required_argument_missing", "HeyGen AI Clipping requires a source video.", 422);
      const settings = normalized.outputSettings && typeof normalized.outputSettings === "object" ? normalized.outputSettings : {};
      const durationTypes = Array.isArray(normalized.durationTypes)
        ? normalized.durationTypes.map(String)
        : (Array.isArray(settings.duration_types) ? settings.duration_types.map(String) : ["30"]);
      const aspect = cleanText(normalized.aspectRatio || settings.aspect_ratio || "portrait", 40);
      if (!["portrait", "square", "landscape"].includes(aspect)) {
        throw apiError("api_arguments_invalid", "HeyGen AI Clipping aspect ratio must be portrait, square, or landscape.");
      }
      if (!durationTypes.length || durationTypes.length > 4 || durationTypes.some(value => !["30", "60", "180", "long"].includes(value))) {
        throw apiError("api_arguments_invalid", "HeyGen AI Clipping duration bands are invalid.");
      }
      result = await request("POST", "/v3/ai-clipping", {
        idempotencyKey: operationId,
        body: {
          video,
          title: normalized.title || undefined,
          input_language: normalized.inputLanguage || undefined,
          output_settings: {
            duration_types: durationTypes,
            aspect_ratio: aspect,
            captions: normalized.captions === undefined ? settings.captions !== false : Boolean(normalized.captions),
            caption_style: normalized.captionStyle || settings.caption_style || undefined,
            prompt: cleanText(normalized.prompt || settings.prompt || "", 500) || undefined
          }
        }
      });
    } else if (action === "list_clipping") {
      result = await request("GET", "/v3/ai-clipping", { query: { limit: normalized.limit || 10, token: normalized.token } });
    } else if (action === "delete_clipping") {
      if (!validIdentifier(normalized.providerJobId)) throw apiError("api_required_argument_missing", "HeyGen AI Clipping delete requires a job id.", 422);
      result = await request("DELETE", `/v3/ai-clipping/${encodeURIComponent(normalized.providerJobId)}`);
    } else if (action === "job_status") {
      result = await pollStatus(normalized);
    } else {
      throw apiError("api_action_unsupported", "That HeyGen media action is not supported.");
    }
    return {
      outcome: normalizeHeyGenApiResult(result, { action }),
      capability: {
        id: action,
        toolName: HEYGEN_CAPABILITY_DEFINITIONS[action].toolName
      },
      result
    };
  }

  return Object.freeze({
    getCurrentUser,
    callAction,
    listVoices,
    listBrandResources,
    uploadAsset,
    listClipping: (args = {}) => callAction("list_clipping", args),
    deleteClipping: (jobId, operationId = "") => callAction("delete_clipping", { providerJobId: jobId, operationId })
  });
}

export function sanitizeHeyGenApiError(error) {
  return Object.freeze({
    ok: false,
    code: error instanceof HeyGenApiError ? error.code : "api_unavailable",
    error: error instanceof HeyGenApiError ? error.message : "HeyGen REST API is unavailable.",
    status: error instanceof HeyGenApiError ? error.status : 503
  });
}

export { HeyGenApiError as HeyGenMcpError, sanitizeHeyGenApiError as sanitizeHeyGenMcpError };
