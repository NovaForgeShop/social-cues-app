export const OPUSCLIP_MCP_ENDPOINT = "https://mcp.opus.pro/mcp";
export const OPUSCLIP_INTEGRATION_MODE = "mcp-oauth";
export const OPUSCLIP_OAUTH_CALLBACK = "https://socialcuesapp.com/api/oauth/opusclip/callback";
export const OPUSCLIP_RELEASE_STAGE = "remote-mcp-oauth";
export const LEGACY_VIZARD_PLATFORM = "vizard";

function text(value = "") {
  return String(value ?? "").trim();
}

function canonicalMcpEndpoint(value = "") {
  try {
    const candidate = new URL(value);
    if (candidate.protocol !== "https:"
      || candidate.username
      || candidate.password
      || candidate.search
      || candidate.hash
      || candidate.hostname !== "mcp.opus.pro"
      || candidate.pathname.replace(/\/+$/, "") !== "/mcp") {
      return "";
    }
    return OPUSCLIP_MCP_ENDPOINT;
  } catch {
    return "";
  }
}

export function resolveOpusClipMcpUrl(value = "") {
  return canonicalMcpEndpoint(text(value)) || OPUSCLIP_MCP_ENDPOINT;
}

export function resolveOpusClipConfiguration(env = {}) {
  const requestedEndpoint = text(env.OPUSCLIP_MCP_URL);
  const endpoint = resolveOpusClipMcpUrl(requestedEndpoint);
  const endpointFallback = Boolean(requestedEndpoint) && requestedEndpoint !== endpoint && requestedEndpoint.replace(/\/+$/, "") !== endpoint;
  const clientId = text(env.OPUSCLIP_OAUTH_CLIENT_ID);
  const clientSecret = text(env.OPUSCLIP_OAUTH_CLIENT_SECRET);
  const secureTokenStorage = !env.VERCEL || Boolean(text(env.OAUTH_TOKEN_ENCRYPTION_KEY));
  const missingEnv = [];
  if (!secureTokenStorage) missingEnv.push("OAUTH_TOKEN_ENCRYPTION_KEY");

  const state = !secureTokenStorage
    ? "token_encryption_missing"
    : "oauth_discovery_required";

  return Object.freeze({
    internal: Object.freeze({
      endpoint,
      clientId,
      clientSecret,
      requestedEndpoint: requestedEndpoint || OPUSCLIP_MCP_ENDPOINT
    }),
    safeReadiness: Object.freeze({
      provider: "opusclip",
      releaseStage: OPUSCLIP_RELEASE_STAGE,
      state,
      readyToDiscover: state === "oauth_discovery_required",
      endpoint,
      endpointValid: true,
      endpointFallback,
      integrationMode: OPUSCLIP_INTEGRATION_MODE,
      modeValid: true,
      secureTokenStorage,
      domain: "socialcuesapp.com",
      callbackUrl: OPUSCLIP_OAUTH_CALLBACK,
      oauthRegistration: clientId ? "configured" : "dynamic-client-registration",
      oauthClientType: clientSecret ? "confidential" : clientId ? "public-pkce" : "dynamic-pkce",
      customerCredentialModel: "customer-owned OAuth account and OpusClip credits",
      socialCuesResellsCredits: false,
      missingEnv: Object.freeze(missingEnv)
    })
  });
}

const capabilityDefinitions = Object.freeze({
  current_user: Object.freeze({
    label: "Account identity",
    names: Object.freeze(["opusclip_whoami", "whoami", "get_current_user", "current_user"]),
    mutates: false,
    allowedArguments: Object.freeze([])
  }),
  get_usage: Object.freeze({
    label: "Usage and credits",
    names: Object.freeze(["opusclip_get_usage", "get_usage"]),
    mutates: false,
    allowedArguments: Object.freeze([])
  }),
  submit_project: Object.freeze({
    label: "Create clipping project",
    names: Object.freeze(["opusclip_submit_project", "submit_project", "create_project", "clip_video"]),
    mutates: true,
    allowedArguments: Object.freeze(["videoUrl", "title", "operationId"])
  }),
  list_projects: Object.freeze({
    label: "List clipping projects",
    names: Object.freeze(["opusclip_list_projects", "list_projects"]),
    mutates: false,
    allowedArguments: Object.freeze([])
  }),
  list_clips: Object.freeze({
    label: "List ranked viral clips",
    names: Object.freeze(["opusclip_list_clips", "list_clips", "opusclip_preview_clips", "preview_clips"]),
    mutates: false,
    allowedArguments: Object.freeze(["projectId", "limit"])
  }),
  describe_clip: Object.freeze({
    label: "Fetch clip detail",
    names: Object.freeze(["opusclip_describe_clip", "describe_clip", "get_clip"]),
    mutates: false,
    allowedArguments: Object.freeze(["projectId", "clipId"])
  }),
  get_transcript: Object.freeze({
    label: "Project transcript",
    names: Object.freeze(["opusclip_get_transcript", "get_transcript"]),
    mutates: false,
    allowedArguments: Object.freeze(["projectId"])
  }),
  list_caption_styles: Object.freeze({
    label: "Caption styles and aspect ratios",
    names: Object.freeze(["opusclip_list_caption_styles", "list_caption_styles"]),
    mutates: false,
    allowedArguments: Object.freeze([])
  }),
  edit_captions: Object.freeze({
    label: "Caption and aspect-ratio styling",
    names: Object.freeze(["opusclip_edit_clip_captions", "edit_clip_captions", "opusclip_edit_clip", "edit_clip"]),
    mutates: true,
    allowedArguments: Object.freeze(["projectId", "clipId", "captionPreset", "aspectRatio", "operationId"])
  })
});

export const OPUSCLIP_CAPABILITY_DEFINITIONS = capabilityDefinitions;
export const OPUSCLIP_CLIPPING_ACTIONS = Object.freeze(Object.keys(capabilityDefinitions)
  .filter(action => action !== "current_user"));

function safeToolName(tool = {}) {
  return text(tool.name).slice(0, 160);
}

export function classifyOpusClipTools(tools = []) {
  const advertised = Array.isArray(tools) ? tools : [];
  const byName = new Map(advertised
    .filter(tool => tool && typeof tool === "object" && safeToolName(tool))
    .map(tool => [safeToolName(tool), tool]));
  const capabilities = [];
  for (const [id, definition] of Object.entries(capabilityDefinitions)) {
    const name = definition.names.find(candidate => byName.has(candidate));
    if (!name) continue;
    const tool = byName.get(name);
    capabilities.push(Object.freeze({
      id,
      label: definition.label,
      toolName: name,
      mutates: definition.mutates,
      inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : null
    }));
  }
  return Object.freeze(capabilities);
}

export function isLegacyVizardRecord(value = {}) {
  if (!value || typeof value !== "object") return false;
  const markers = [value.platform, value.provider, value.oauthProvider, value.id, value.serviceId]
    .map(item => text(item).toLowerCase());
  return markers.includes(LEGACY_VIZARD_PLATFORM) || markers.includes("vizardai");
}

export function normalizeLegacyClippingWorkspace(model = {}) {
  if (!model || typeof model !== "object" || Array.isArray(model)) {
    return { model: {}, changed: false };
  }
  let changed = false;
  if (!Array.isArray(model.connectedAccounts)) {
    model.connectedAccounts = [];
    changed = true;
  } else {
    const nextAccounts = model.connectedAccounts.filter(account => account && typeof account === "object");
    if (nextAccounts.length !== model.connectedAccounts.length) {
      model.connectedAccounts = nextAccounts;
      changed = true;
    }
  }
  if (model.integrations && typeof model.integrations === "object" && !Array.isArray(model.integrations)) {
    if (Object.prototype.hasOwnProperty.call(model.integrations, "vizard") && !model.integrations.opusclip) {
      model.integrations.opusclip = "OpusClip Remote MCP OAuth replaced the retired Vizard clipping lane";
      changed = true;
    }
  }
  if (model.onboarding && typeof model.onboarding === "object" && Array.isArray(model.onboarding.selectedPlatforms)) {
    const mapped = model.onboarding.selectedPlatforms.map(id => String(id) === "vizard" ? "opusclip" : id);
    if (mapped.some((id, index) => id !== model.onboarding.selectedPlatforms[index])) {
      model.onboarding.selectedPlatforms = [...new Set(mapped)];
      changed = true;
    }
  }
  return { model, changed };
}

function accountConnection(account = null) {
  return Boolean(account
    && account.platform === "opusclip"
    && account.oauthProvider === "opusclip"
    && account.status === "connected"
    && account.providerAccountId
    && account.tokenStored !== false);
}

export function opusClipReadiness({ configuration, account = null, tools = null } = {}) {
  const safe = configuration?.safeReadiness || resolveOpusClipConfiguration({}).safeReadiness;
  const connected = accountConnection(account);
  const oauthIssuerVerified = Boolean(account?.profile?.oauthMetadata?.issuer);
  const capabilities = classifyOpusClipTools(tools || account?.profile?.advertisedTools || []);
  const identityTool = capabilities.some(item => item.id === "current_user");
  const clippingTools = capabilities.filter(item => OPUSCLIP_CLIPPING_ACTIONS.includes(item.id));
  const clippingState = !connected
    ? "account_not_connected"
    : !identityTool
      ? "identity_capability_missing"
      : !clippingTools.length
        ? "clipping_capability_missing"
        : "ready";

  return Object.freeze({
    ok: true,
    provider: "opusclip",
    releaseStage: safe.releaseStage,
    endpoint: safe.endpoint,
    callbackUrl: safe.callbackUrl,
    integrationMode: safe.integrationMode,
    customerCredentialModel: safe.customerCredentialModel,
    socialCuesResellsCredits: false,
    secureTokenStorage: Object.freeze({ ready: safe.secureTokenStorage }),
    oauthDiscovery: Object.freeze({
      state: oauthIssuerVerified ? "verified" : safe.readyToDiscover ? "required" : "unavailable",
      verified: oauthIssuerVerified
    }),
    oauthRegistration: Object.freeze({
      state: safe.oauthRegistration,
      configured: true,
      dynamic: safe.oauthRegistration === "dynamic-client-registration"
    }),
    authenticatedAccount: Object.freeze({ state: connected ? "connected" : "not_connected", connected }),
    supportedTools: capabilities.map(item => ({ id: item.id, label: item.label, mutates: item.mutates })),
    clipping: Object.freeze({ state: clippingState, ready: clippingState === "ready" }),
    connectRoute: safe.readyToDiscover ? "/api/oauth/opusclip/start" : null,
    reconnectRoute: connected ? "/api/oauth/opusclip/start" : null,
    disconnectRoute: connected ? "/api/opusclip/disconnect" : null,
    refreshRoute: connected ? "/api/opusclip/refresh" : null,
    missingEnv: [...safe.missingEnv],
    legacyVizard: Object.freeze({
      replaced: true,
      platform: LEGACY_VIZARD_PLATFORM,
      availability: "retired"
    })
  });
}
