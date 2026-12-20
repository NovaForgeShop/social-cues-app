import {
  OPUSCLIP_CAPABILITY_DEFINITIONS,
  OPUSCLIP_MCP_ENDPOINT,
  classifyOpusClipTools,
  resolveOpusClipMcpUrl
} from "./opusclip-integration.mjs";

const defaultTimeoutMs = 20_000;
const defaultMaxResponseBytes = 512 * 1024;
const mcpProtocolVersion = "2025-06-18";
export const OPUSCLIP_MCP_TOOL_LIST_LIMIT = 250;

export class OpusClipMcpError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "OpusClipMcpError";
    this.code = code;
    this.status = status;
  }
}

function mcpError(code, message, status = 400) {
  return new OpusClipMcpError(code, message, status);
}

function exactEndpoint(value) {
  try {
    const parsed = new URL(value);
    const canonical = new URL(resolveOpusClipMcpUrl(value));
    return parsed.protocol === "https:"
      && parsed.username === ""
      && parsed.password === ""
      && parsed.search === ""
      && parsed.hash === ""
      && parsed.origin === canonical.origin
      && parsed.pathname.replace(/\/+$/, "") === canonical.pathname;
  } catch {
    return false;
  }
}

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

async function boundedBody(response, maxResponseBytes) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxResponseBytes) throw mcpError("mcp_response_too_large", "OpusClip MCP returned an oversized response.", 502);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxResponseBytes) {
    throw mcpError("mcp_response_too_large", "OpusClip MCP returned an oversized response.", 502);
  }
  return body;
}

function parseMcpPayload(body, contentType, expectedId) {
  let payloads = [];
  if (/text\/event-stream/i.test(contentType || "")) {
    payloads = String(body).split(/\r?\n/)
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trim())
      .filter(value => value && value !== "[DONE]")
      .map(value => {
        try { return JSON.parse(value); } catch { return null; }
      })
      .filter(Boolean);
  } else if (String(body).trim()) {
    try { payloads = [JSON.parse(body)]; }
    catch { throw mcpError("mcp_response_invalid", "OpusClip MCP returned an invalid response.", 502); }
  }
  const payload = payloads.find(item => String(item?.id) === String(expectedId)) || payloads.at(-1) || null;
  if (!payload || typeof payload !== "object") throw mcpError("mcp_response_invalid", "OpusClip MCP returned no usable response.", 502);
  if (payload.error) throw mcpError("mcp_tool_failed", "OpusClip MCP could not complete the requested operation.", 502);
  return payload.result;
}

const argumentAliases = Object.freeze({
  videoUrl: Object.freeze(["videoUrl", "video_url", "url", "source_url", "youtube_url", "sourceUrl"]),
  title: Object.freeze(["title", "name", "project_name", "projectName"]),
  projectId: Object.freeze(["projectId", "project_id", "id"]),
  clipId: Object.freeze(["clipId", "clip_id"]),
  limit: Object.freeze(["limit", "count", "max"]),
  captionPreset: Object.freeze(["captionPreset", "caption_preset", "preset", "style"]),
  aspectRatio: Object.freeze(["aspectRatio", "aspect_ratio", "ratio"]),
  operationId: Object.freeze(["operationId", "operation_id", "idempotency_key"])
});

const boundedText = Object.freeze({
  title: 200,
  captionPreset: 80,
  aspectRatio: 16
});

function validIdentifier(value, max = 500) {
  const candidate = String(value ?? "");
  return candidate.length > 0 && candidate.length <= max && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(candidate);
}

function validHttpsUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && !url.username && !url.password && url.href.length <= 2000;
  } catch {
    return false;
  }
}

function normalizeLogicalArguments(action, args = {}, tool = {}) {
  const definition = OPUSCLIP_CAPABILITY_DEFINITIONS[action];
  if (!definition) throw mcpError("mcp_action_unsupported", "That OpusClip clipping action is not supported.");
  if (!args || typeof args !== "object" || Array.isArray(args)) throw mcpError("mcp_arguments_invalid", "OpusClip clipping arguments must be an object.");
  const suppliedKeys = Object.keys(args);
  if (suppliedKeys.length > 12 || suppliedKeys.some(key => !definition.allowedArguments.includes(key))) {
    throw mcpError("mcp_arguments_invalid", "OpusClip clipping arguments include an unsupported field.");
  }
  const schemaProperties = tool.inputSchema?.properties && typeof tool.inputSchema.properties === "object"
    ? tool.inputSchema.properties
    : {};
  if (definition.mutates && !Object.keys(schemaProperties).length) {
    throw mcpError("mcp_schema_missing", "OpusClip did not advertise a bounded input schema for this tool.", 503);
  }
  const normalized = {};
  for (const logicalKey of suppliedKeys) {
    const value = args[logicalKey];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw mcpError("mcp_arguments_invalid", "OpusClip clipping arguments must use bounded scalar values.");
    }
    const candidate = String(value);
    if (logicalKey === "videoUrl") {
      if (!validHttpsUrl(candidate)) throw mcpError("mcp_arguments_invalid", "OpusClip videoUrl must be an HTTPS URL.");
    } else if (logicalKey === "limit") {
      const numeric = Number(candidate);
      if (!Number.isInteger(numeric) || numeric < 1 || numeric > 50) {
        throw mcpError("mcp_arguments_invalid", "OpusClip limit is outside the allowed range.");
      }
    } else if (boundedText[logicalKey]) {
      if (!candidate.trim() || candidate.length > boundedText[logicalKey]) {
        throw mcpError("mcp_arguments_invalid", `OpusClip ${logicalKey} is outside the allowed length.`);
      }
    } else if (!validIdentifier(candidate) && logicalKey !== "operationId") {
      throw mcpError("mcp_arguments_invalid", `OpusClip ${logicalKey} is invalid.`);
    }
    const providerKey = (argumentAliases[logicalKey] || [logicalKey]).find(key => Object.prototype.hasOwnProperty.call(schemaProperties, key));
    if (!providerKey) {
      if (!Object.keys(schemaProperties).length && !definition.mutates) continue;
      const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
      if (!required.includes(logicalKey) && !(argumentAliases[logicalKey] || []).some(alias => required.includes(alias))) continue;
      throw mcpError("mcp_schema_mismatch", `OpusClip did not advertise an input field for ${logicalKey}.`, 503);
    }
    const property = schemaProperties[providerKey] || {};
    normalized[providerKey] = property.type === "number" ? Number(value)
      : property.type === "boolean" ? Boolean(value)
      : candidate;
  }
  const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
  if (required.some(key => normalized[key] === undefined)) {
    throw mcpError("mcp_required_argument_missing", "OpusClip requires an input that Social Cues cannot safely infer.", 422);
  }
  return normalized;
}

function payloadObject(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const textContent = Array.isArray(result?.content)
    ? result.content.find(item => item?.type === "text" && typeof item.text === "string")?.text
    : "";
  if (textContent) {
    try {
      const parsed = JSON.parse(textContent);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      return { message: cleanText(textContent, 1000) };
    }
  }
  return result && typeof result === "object" ? result : {};
}

function nestedCandidate(payload = {}) {
  for (const candidate of [payload.user, payload.org, payload.organization, payload.account, payload.data, payload.result, payload]) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) return candidate;
  }
  return {};
}

function safeOpusClipUrl(value = "") {
  if (!value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (host !== "opus.pro" && !host.endsWith(".opus.pro") && host !== "opusclip.com" && !host.endsWith(".opusclip.com")) return null;
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

export function normalizeOpusClipIdentity(result) {
  const payload = payloadObject(result);
  const candidate = nestedCandidate(payload);
  const accountId = cleanText(
    candidate.id || candidate.org_id || candidate.orgId || candidate.organization_id || candidate.user_id || candidate.userId || candidate.account_id || candidate.accountId,
    500
  );
  if (!validIdentifier(accountId)) throw mcpError("mcp_identity_unverified", "OpusClip did not return a stable current-user identity.", 502);
  return Object.freeze({
    accountId,
    displayName: cleanText(candidate.display_name || candidate.displayName || candidate.name || candidate.org_name || "OpusClip account", 200),
    plan: cleanText(candidate.plan?.name || candidate.plan_name || candidate.plan || "", 120)
  });
}

function normalizedStatus(value = "") {
  const status = cleanText(value, 80).toLowerCase().replace(/[\s-]+/g, "_");
  if (["complete", "completed", "succeeded", "success", "ready"].includes(status)) return "completed";
  if (["failed", "error", "cancelled", "canceled"].includes(status)) return "failed";
  return "processing";
}

export function normalizeOpusClipToolResult(result) {
  const payload = payloadObject(result);
  const candidate = nestedCandidate(payload);
  const clips = Array.isArray(candidate.clips) ? candidate.clips : Array.isArray(payload.clips) ? payload.clips : [];
  return Object.freeze({
    status: normalizedStatus(candidate.status || candidate.state || payload.status || payload.state),
    projectId: validIdentifier(cleanText(candidate.project_id || candidate.projectId || payload.project_id, 500))
      ? cleanText(candidate.project_id || candidate.projectId || payload.project_id, 500)
      : null,
    clipId: validIdentifier(cleanText(candidate.clip_id || candidate.clipId || payload.clip_id, 500))
      ? cleanText(candidate.clip_id || candidate.clipId || payload.clip_id, 500)
      : null,
    previewUrl: safeOpusClipUrl(candidate.preview_url || candidate.previewUrl || candidate.url || payload.preview_url),
    clipCount: clips.length,
    message: cleanText(candidate.message || payload.message || "", 500)
  });
}

export function createOpusClipMcpClient({
  accessToken,
  fetchImpl = globalThis.fetch,
  endpoint = OPUSCLIP_MCP_ENDPOINT,
  timeoutMs = defaultTimeoutMs,
  maxResponseBytes = defaultMaxResponseBytes
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  const canonicalEndpoint = resolveOpusClipMcpUrl(endpoint);
  if (!exactEndpoint(canonicalEndpoint)) throw mcpError("mcp_endpoint_invalid", "OpusClip MCP must use the approved fixed endpoint.");
  if (!cleanText(accessToken, 8192)) throw mcpError("mcp_not_authenticated", "Connect OpusClip before using clipping tools.", 401);
  const timeout = Math.max(250, Math.min(Number(timeoutMs) || defaultTimeoutMs, 60_000));
  const responseLimit = Math.max(1024, Math.min(Number(maxResponseBytes) || defaultMaxResponseBytes, 2 * 1024 * 1024));
  let requestId = 0;
  let sessionId = "";
  let initialized = false;
  let advertisedTools = null;

  async function send(method, params = undefined, { notification = false } = {}) {
    const id = notification ? undefined : ++requestId;
    const payload = { jsonrpc: "2.0", method };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let response;
    try {
      const headers = {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": mcpProtocolVersion
      };
      if (sessionId) headers["Mcp-Session-Id"] = sessionId;
      response = await fetchImpl(canonicalEndpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === "AbortError") throw mcpError("mcp_timeout", "OpusClip MCP timed out.", 504);
      throw mcpError("mcp_unavailable", "OpusClip MCP is unavailable.", 503);
    } finally {
      clearTimeout(timer);
    }
    const nextSessionId = cleanText(response.headers?.get?.("mcp-session-id"), 200);
    if (nextSessionId && /^[A-Za-z0-9._:-]+$/.test(nextSessionId)) sessionId = nextSessionId;
    if (notification && [200, 202, 204].includes(response.status)) return null;
    const body = await boundedBody(response, responseLimit);
    if (!response.ok) throw mcpError(response.status === 401 ? "mcp_not_authenticated" : "mcp_request_failed", "OpusClip MCP rejected the request.", response.status === 401 ? 401 : 502);
    return parseMcpPayload(body, response.headers?.get?.("content-type") || "", id);
  }

  async function initialize() {
    if (initialized) return;
    const result = await send("initialize", {
      protocolVersion: mcpProtocolVersion,
      capabilities: {},
      clientInfo: { name: "social-cues", version: "r4.8" }
    });
    if (!result?.protocolVersion) throw mcpError("mcp_initialize_invalid", "OpusClip MCP initialization was incomplete.", 502);
    await send("notifications/initialized", {}, { notification: true });
    initialized = true;
  }

  async function listTools({ refresh = false } = {}) {
    await initialize();
    if (advertisedTools && !refresh) return advertisedTools;
    const collected = [];
    const seen = new Set();
    let cursor = "";
    for (let page = 0; page < 10 && collected.length < OPUSCLIP_MCP_TOOL_LIST_LIMIT; page += 1) {
      const result = await send("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(result?.tools)) throw mcpError("mcp_tools_invalid", "OpusClip MCP did not advertise a tool list.", 502);
      for (const tool of result.tools) {
        const name = cleanText(tool?.name, 160);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        collected.push(tool);
        if (collected.length >= OPUSCLIP_MCP_TOOL_LIST_LIMIT) break;
      }
      const nextCursor = cleanText(result.nextCursor || result.next_cursor, 200);
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    advertisedTools = collected.slice(0, OPUSCLIP_MCP_TOOL_LIST_LIMIT).map(tool => ({
      name: cleanText(tool?.name, 160),
      description: cleanText(tool?.description, 1000),
      inputSchema: tool?.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : null
    })).filter(tool => tool.name);
    return advertisedTools;
  }

  async function invokeCapability(capabilityId, args = {}) {
    const tools = await listTools();
    const capability = classifyOpusClipTools(tools).find(item => item.id === capabilityId);
    if (!capability) {
      throw mcpError(
        "mcp_capability_unavailable",
        `OpusClip did not advertise a tool for ${capabilityId}. Refresh the connection after OpusClip exposes that clipping capability.`,
        409
      );
    }
    const tool = tools.find(item => item.name === capability.toolName);
    const result = await send("tools/call", {
      name: capability.toolName,
      arguments: normalizeLogicalArguments(capabilityId, args, tool),
      _meta: args.operationId ? { operationId: String(args.operationId) } : undefined
    });
    if (result?.isError) throw mcpError("mcp_tool_failed", "OpusClip could not complete the requested clipping operation.", 502);
    return { result, tools, capability };
  }

  async function getCurrentUser() {
    const invocation = await invokeCapability("current_user", {});
    return { identity: normalizeOpusClipIdentity(invocation.result), tools: invocation.tools };
  }

  async function callAction(action, args = {}) {
    if (action === "current_user" || !OPUSCLIP_CAPABILITY_DEFINITIONS[action]) {
      throw mcpError("mcp_action_unsupported", "That OpusClip clipping action is not supported.");
    }
    const invocation = await invokeCapability(action, args);
    return {
      outcome: normalizeOpusClipToolResult(invocation.result),
      tools: invocation.tools,
      capability: invocation.capability,
      result: invocation.result
    };
  }

  return Object.freeze({ initialize, listTools, getCurrentUser, callAction });
}

export function sanitizeOpusClipMcpError(error) {
  return Object.freeze({
    ok: false,
    code: error instanceof OpusClipMcpError ? error.code : "mcp_unavailable",
    error: error instanceof OpusClipMcpError ? error.message : "OpusClip MCP is unavailable.",
    status: error instanceof OpusClipMcpError ? error.status : 503
  });
}
