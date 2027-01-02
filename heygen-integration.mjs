export const HEYGEN_API_BASE = "https://api.heygen.com";
export const HEYGEN_OAUTH_AUTHORIZE_URL = "https://app.heygen.com/oauth/authorize";
export const HEYGEN_OAUTH_TOKEN_URL = "https://api2.heygen.com/v1/oauth/token";
export const HEYGEN_OAUTH_REFRESH_URL = "https://api2.heygen.com/v1/oauth/refresh_token";
export const HEYGEN_OAUTH_REVOKE_URL = "https://api2.heygen.com/v1/oauth/revoke";
export const HEYGEN_OAUTH_ISSUER = "https://app.heygen.com";
export const HEYGEN_INTEGRATION_MODE = "rest-oauth";
export const HEYGEN_OAUTH_CALLBACK = "https://socialcuesapp.com/api/oauth/heygen/callback";
export const HEYGEN_RELEASE_STAGE = "partner-approval-gated";

const trueValues = new Set(["1", "true", "yes", "approved", "whitelisted"]);

function text(value = "") {
  return String(value ?? "").trim();
}

function truthy(value = "") {
  return trueValues.has(text(value).toLowerCase());
}

function sameCanonicalApiBase(value = "") {
  try {
    const candidate = new URL(value);
    const canonical = new URL(HEYGEN_API_BASE);
    return candidate.protocol === "https:"
      && candidate.username === ""
      && candidate.password === ""
      && candidate.search === ""
      && candidate.hash === ""
      && candidate.origin === canonical.origin
      && (candidate.pathname === "/" || candidate.pathname === "");
  } catch {
    return false;
  }
}

export function heyGenRestOAuthMetadata() {
  return Object.freeze({
    resource: HEYGEN_API_BASE,
    issuer: HEYGEN_OAUTH_ISSUER,
    authorizationEndpoint: HEYGEN_OAUTH_AUTHORIZE_URL,
    tokenEndpoint: HEYGEN_OAUTH_TOKEN_URL,
    refreshEndpoint: HEYGEN_OAUTH_REFRESH_URL,
    registrationEndpoint: null,
    revocationEndpoint: HEYGEN_OAUTH_REVOKE_URL,
    scopesSupported: Object.freeze([]),
    tokenEndpointAuthMethods: Object.freeze(["none"])
  });
}

export function resolveHeyGenConfiguration(env = {}) {
  const endpoint = text(env.HEYGEN_API_BASE) || HEYGEN_API_BASE;
  const mode = text(env.HEYGEN_INTEGRATION_MODE) || HEYGEN_INTEGRATION_MODE;
  const domainWhitelisted = truthy(env.HEYGEN_DOMAIN_WHITELISTED);
  const clientId = text(env.HEYGEN_OAUTH_CLIENT_ID);
  const endpointValid = sameCanonicalApiBase(endpoint);
  const modeValid = mode === HEYGEN_INTEGRATION_MODE || mode === "mcp-oauth";
  const secureTokenStorage = !env.VERCEL || Boolean(text(env.OAUTH_TOKEN_ENCRYPTION_KEY));
  const missingEnv = [];
  if (!secureTokenStorage) missingEnv.push("OAUTH_TOKEN_ENCRYPTION_KEY");
  if (!domainWhitelisted) missingEnv.push("HEYGEN_DOMAIN_WHITELISTED");
  if (!clientId) missingEnv.push("HEYGEN_OAUTH_CLIENT_ID");

  const state = !endpointValid
    ? "api_endpoint_invalid"
    : !modeValid
      ? "integration_mode_invalid"
      : !secureTokenStorage
        ? "token_encryption_missing"
        : !domainWhitelisted
          ? "domain_approval_pending"
          : !clientId
            ? "oauth_registration_pending"
            : "oauth_ready";

  return Object.freeze({
    internal: Object.freeze({ endpoint: HEYGEN_API_BASE, clientId, clientSecret: "" }),
    safeReadiness: Object.freeze({
      provider: "heygen",
      releaseStage: HEYGEN_RELEASE_STAGE,
      state,
      readyToDiscover: state === "oauth_ready",
      readyToConnect: state === "oauth_ready",
      endpoint: endpointValid ? HEYGEN_API_BASE : null,
      endpointValid,
      integrationMode: HEYGEN_INTEGRATION_MODE,
      modeValid,
      secureTokenStorage,
      domain: "socialcuesapp.com",
      domainWhitelisted,
      callbackUrl: HEYGEN_OAUTH_CALLBACK,
      oauthRegistration: clientId ? "configured" : "pending-provider-instructions",
      oauthClientType: clientId ? "public-pkce" : "unavailable",
      customerCredentialModel: "customer-owned OAuth account and HeyGen credits",
      socialCuesResellsCredits: false,
      missingEnv: Object.freeze(missingEnv)
    })
  });
}

const capabilityDefinitions = Object.freeze({
  current_user: Object.freeze({
    label: "Account identity",
    toolName: "get_v3_users_me",
    mutates: false,
    allowedArguments: Object.freeze([])
  }),
  prompt_to_video: Object.freeze({
    label: "Video Agent prompt-to-video",
    toolName: "post_v3_video_agents",
    mutates: true,
    allowedArguments: Object.freeze(["prompt", "title", "brandKitId", "glossaryId", "avatarId", "voiceId", "files", "orientation", "operationId"])
  }),
  revise_video: Object.freeze({
    label: "Video Agent chat revision",
    toolName: "post_v3_video_agents_session",
    mutates: true,
    allowedArguments: Object.freeze(["prompt", "sessionId", "sourceAssetId", "parentVersionId", "editPlan", "operationId"])
  }),
  session_resources: Object.freeze({
    label: "Session resources",
    toolName: "get_v3_video_agents_session",
    mutates: false,
    allowedArguments: Object.freeze(["sessionId", "sourceAssetId"])
  }),
  create_variant: Object.freeze({
    label: "Session video variant",
    toolName: "post_v3_video_agents_session",
    mutates: true,
    allowedArguments: Object.freeze(["prompt", "sessionId", "sourceAssetId", "parentVersionId", "editPlan", "operationId"])
  }),
  avatar_video: Object.freeze({
    label: "Avatar or image video",
    toolName: "post_v3_videos",
    mutates: true,
    allowedArguments: Object.freeze(["prompt", "script", "avatarId", "imageAssetId", "voiceId", "title", "audioAssetId", "engine", "operationId"])
  }),
  template_video: Object.freeze({
    label: "Template video",
    toolName: "post_v3_templates",
    mutates: true,
    allowedArguments: Object.freeze(["templateId", "prompt", "title", "voiceId", "variables", "operationId"])
  }),
  list_voices: Object.freeze({
    label: "Voice catalog",
    toolName: "get_v3_voices",
    mutates: false,
    allowedArguments: Object.freeze(["locale"])
  }),
  replace_audio: Object.freeze({
    label: "Lip-sync or audio replacement",
    toolName: "post_v3_lipsyncs",
    mutates: true,
    allowedArguments: Object.freeze(["sourceAssetId", "audioAssetId", "voiceId", "parentVersionId", "sourceUrl", "audioUrl", "video", "audio", "title", "operationId"])
  }),
  translate_video: Object.freeze({
    label: "Video translation",
    toolName: "post_v3_video_translations",
    mutates: true,
    allowedArguments: Object.freeze(["sourceAssetId", "locale", "glossaryId", "parentVersionId", "outputLanguages", "sourceUrl", "video", "title", "operationId"])
  }),
  remove_fillers: Object.freeze({
    label: "Filler-word removal",
    toolName: "post_v3_filler_word_removals",
    mutates: true,
    allowedArguments: Object.freeze(["sourceAssetId", "parentVersionId", "sourceUrl", "video", "title", "operationId"])
  }),
  brand_resources: Object.freeze({
    label: "Brand kits and glossaries",
    toolName: "get_v3_brand_kits",
    mutates: false,
    allowedArguments: Object.freeze(["locale"])
  }),
  job_status: Object.freeze({
    label: "Generation status",
    toolName: "get_v3_job_status",
    mutates: false,
    allowedArguments: Object.freeze(["providerJobId", "sessionId", "sourceAction", "operationId"])
  }),
  upload_asset: Object.freeze({
    label: "Source asset upload",
    toolName: "post_v3_assets",
    mutates: true,
    allowedArguments: Object.freeze(["sourceUrl", "fileName", "mediaType", "contentBase64", "operationId"])
  }),
  ai_clipping: Object.freeze({
    label: "AI Clipping",
    toolName: "post_v3_ai_clipping",
    mutates: true,
    allowedArguments: Object.freeze([
      "sourceAssetId", "parentVersionId", "sourceUrl", "heygenAssetId", "video", "title", "prompt",
      "aspectRatio", "durationTypes", "captions", "captionStyle", "inputLanguage", "outputSettings", "operationId"
    ])
  }),
  list_clipping: Object.freeze({
    label: "List AI Clipping jobs",
    toolName: "get_v3_ai_clipping",
    mutates: false,
    allowedArguments: Object.freeze(["limit", "token"])
  }),
  delete_clipping: Object.freeze({
    label: "Delete AI Clipping job",
    toolName: "delete_v3_ai_clipping",
    mutates: true,
    allowedArguments: Object.freeze(["providerJobId", "operationId"])
  })
});

export const HEYGEN_CAPABILITY_DEFINITIONS = capabilityDefinitions;
export const HEYGEN_MEDIA_ACTIONS = Object.freeze(Object.keys(capabilityDefinitions)
  .filter(action => capabilityDefinitions[action].mutates && action !== "delete_clipping"));

export function heyGenRestCapabilities() {
  return Object.freeze(Object.entries(capabilityDefinitions).map(([id, definition]) => Object.freeze({
    id,
    label: definition.label,
    toolName: definition.toolName,
    mutates: definition.mutates
  })));
}

export function classifyHeyGenTools(tools = []) {
  const advertised = Array.isArray(tools) ? tools : [];
  if (!advertised.length) return heyGenRestCapabilities();
  const names = new Set(advertised.map(tool => text(tool?.name || tool?.toolName)).filter(Boolean));
  return Object.freeze(heyGenRestCapabilities().filter(item => names.has(item.toolName) || names.has(item.id)));
}

function accountConnection(account = null) {
  return Boolean(account
    && account.platform === "heygen"
    && account.oauthProvider === "heygen"
    && account.status === "connected"
    && account.providerAccountId
    && account.tokenStored !== false);
}

function creditState(account = null) {
  const credits = account?.profile?.credits;
  const rawRemaining = credits?.remaining;
  const hasRemaining = rawRemaining !== null && rawRemaining !== undefined && rawRemaining !== "" && Number.isFinite(Number(rawRemaining));
  const remaining = hasRemaining ? Number(rawRemaining) : null;
  if (credits?.available === false || (hasRemaining && remaining <= 0)) {
    return { state: "depleted", available: false, remaining };
  }
  if (credits?.available === true || (hasRemaining && remaining > 0)) {
    return { state: "available", available: true, remaining };
  }
  return { state: "unverified", available: false, remaining: null };
}

export function heyGenReadiness({ configuration, account = null, tools = null, durableRepositoryReady = true } = {}) {
  const safe = configuration?.safeReadiness || resolveHeyGenConfiguration({}).safeReadiness;
  const connected = accountConnection(account);
  const oauthIssuerVerified = Boolean(account?.profile?.oauthMetadata?.issuer);
  const capabilities = tools ? classifyHeyGenTools(tools) : (connected ? heyGenRestCapabilities() : []);
  const credits = creditState(account);
  const identityReady = connected && Boolean(account?.providerAccountId);
  const generationTools = capabilities.filter(item => HEYGEN_MEDIA_ACTIONS.includes(item.id));
  const generationState = !connected
    ? "account_not_connected"
    : !identityReady
      ? "identity_capability_missing"
      : !credits.available
        ? credits.state === "depleted" ? "credits_depleted" : "credits_unverified"
        : !generationTools.length
          ? "generation_capability_missing"
          : !durableRepositoryReady
            ? "durable_repository_pending"
            : "ready";

  return Object.freeze({
    ok: true,
    provider: "heygen",
    releaseStage: safe.releaseStage,
    endpoint: safe.endpoint,
    callbackUrl: safe.callbackUrl,
    integrationMode: safe.integrationMode,
    customerCredentialModel: safe.customerCredentialModel,
    socialCuesResellsCredits: false,
    secureTokenStorage: Object.freeze({ ready: safe.secureTokenStorage }),
    durableRepository: Object.freeze({
      ready: Boolean(durableRepositoryReady),
      state: durableRepositoryReady ? "ready" : "writes_held"
    }),
    domainApproval: Object.freeze({ state: safe.domainWhitelisted ? "approved" : "pending", approved: safe.domainWhitelisted }),
    oauthDiscovery: Object.freeze({
      state: oauthIssuerVerified ? "verified" : safe.readyToConnect ? "ready" : "unavailable",
      verified: oauthIssuerVerified
    }),
    oauthRegistration: Object.freeze({ state: safe.oauthRegistration, configured: safe.oauthRegistration === "configured" }),
    authenticatedAccount: Object.freeze({ state: connected ? "connected" : "not_connected", connected }),
    credits: Object.freeze(credits),
    supportedTools: capabilities.map(item => ({ id: item.id, label: item.label, mutates: item.mutates })),
    clipping: Object.freeze({
      ready: generationState === "ready",
      aspectRatios: Object.freeze(["portrait", "square", "landscape"]),
      durationTypes: Object.freeze(["30", "60", "180", "long"])
    }),
    generation: Object.freeze({ state: generationState, ready: generationState === "ready" }),
    connectRoute: safe.readyToConnect ? "/api/oauth/heygen/start" : null,
    reconnectRoute: connected ? "/api/oauth/heygen/start" : null,
    disconnectRoute: connected ? "/api/heygen/disconnect" : null,
    refreshRoute: connected ? "/api/heygen/refresh" : null,
    missingEnv: [...safe.missingEnv]
  });
}

export function heyGenIntakeProjection() {
  return Object.freeze({
    submissionAuthorized: false,
    fields: Object.freeze([
      Object.freeze({ id: "operator_legal_name", value: null, state: "operator-input-required" }),
      Object.freeze({ id: "work_email", value: "mr.barton@socialcuesapp.com", state: "resolved" }),
      Object.freeze({ id: "company_name", value: "Social Cues App LLC", state: "legal-name-confirmation-required" }),
      Object.freeze({ id: "platform_description", value: "Social Cues is an AI-assisted social media management platform for small businesses, creators, marketers, and agencies. Users plan campaigns, generate and edit content, approve assets, schedule and publish through connected social accounts, and measure results.", state: "resolved" }),
      Object.freeze({ id: "integration_description", value: "Request a HeyGen REST API OAuth 2.0 app with PKCE for third-party access. Callback: https://socialcuesapp.com/api/oauth/heygen/callback. Connect each user's own HeyGen account by OAuth to generate and revise videos with HeyGen Video Agent, avatars, voices, lip-sync, filler-word removal, translation, and native AI Clipping. Social Cues will version, preview, approve, schedule, and publish the resulting assets. Customers will not handle API keys. Production domain: socialcuesapp.com.", state: "resolved" }),
      Object.freeze({ id: "company_country", value: null, state: "legal-country-required" })
    ])
  });
}
