// Platform-funded ElevenLabs TTS metering.
// Workspace monthly character caps stay server-owned so Phase 5 billing can
// later supply the same tier -> cap mapping without changing enforcement.

export const ELEVENLABS_TTS_USAGE_KEY = "elevenlabsTtsUsage";

export const ELEVENLABS_TTS_PLAN_TIERS = Object.freeze(["free", "trial", "starter", "pro", "studio"]);

export const ELEVENLABS_TTS_MONTHLY_CHARACTER_CAPS = Object.freeze({
  free: 2500,
  trial: 10000,
  starter: 25000,
  pro: 100000,
  studio: 250000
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
  "owner-full-access": "studio",
  highest: "studio",
  "highest-tier-test": "studio"
});

export function utcMonthKey(now = Date.now()) {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function nextUtcMonthStartIso(now = Date.now()) {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0, 0)).toISOString();
}

export function normalizeElevenlabsTtsTier(value = "") {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return "free";
  if (TIER_ALIASES[normalized]) return TIER_ALIASES[normalized];
  if (normalized.includes("studio") || normalized.includes("agency") || normalized.includes("owner")) return "studio";
  if (normalized.includes("pro") || normalized.includes("growth")) return "pro";
  if (normalized.includes("starter") || normalized.includes("business")) return "starter";
  if (normalized.includes("trial") || normalized.includes("alpha")) return "trial";
  return "free";
}

export function workspaceElevenlabsTtsTier(user = {}, entitlement = null) {
  const source = entitlement && typeof entitlement === "object" ? entitlement : (user?.entitlement || {});
  return normalizeElevenlabsTtsTier(
    source.selectedPlan
    || source.tier
    || source.access
    || user?.plan
    || ""
  );
}

export function monthlyCharacterCapForTier(tier = "free", override = null) {
  const numericOverride = Number(override);
  if (Number.isFinite(numericOverride) && numericOverride > 0) return Math.floor(numericOverride);
  const normalized = normalizeElevenlabsTtsTier(tier);
  return ELEVENLABS_TTS_MONTHLY_CHARACTER_CAPS[normalized] || ELEVENLABS_TTS_MONTHLY_CHARACTER_CAPS.free;
}

export function emptyElevenlabsTtsUsage(now = Date.now()) {
  return {
    period: utcMonthKey(now),
    charactersUsed: 0,
    requestCount: 0,
    characterLimitOverride: null,
    lastGeneratedAt: null,
    lastGenerationCharacters: 0,
    updatedAt: new Date(now).toISOString()
  };
}

export function normalizeElevenlabsTtsUsage(usage = {}, now = Date.now()) {
  const currentPeriod = utcMonthKey(now);
  const source = usage && typeof usage === "object" ? usage : {};
  const storedPeriod = String(source.period || "");
  const rolledOver = storedPeriod !== currentPeriod;
  const override = Number(source.characterLimitOverride);
  return {
    period: currentPeriod,
    charactersUsed: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.charactersUsed || 0))),
    requestCount: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.requestCount || 0))),
    characterLimitOverride: Number.isFinite(override) && override > 0 ? Math.floor(override) : null,
    lastGeneratedAt: rolledOver ? null : (source.lastGeneratedAt || null),
    lastGenerationCharacters: rolledOver ? 0 : Math.max(0, Math.floor(Number(source.lastGenerationCharacters || 0))),
    updatedAt: rolledOver ? new Date(now).toISOString() : (source.updatedAt || new Date(now).toISOString())
  };
}

export function retainServerOwnedElevenlabsTtsUsage(incomingUsage, existingUsage, now = Date.now()) {
  if (existingUsage && typeof existingUsage === "object") {
    return normalizeElevenlabsTtsUsage(existingUsage, now);
  }
  return emptyElevenlabsTtsUsage(now);
}

export function publicElevenlabsTtsUsage(usage = {}, { tier = "free", now = Date.now() } = {}) {
  const normalized = normalizeElevenlabsTtsUsage(usage, now);
  const characterLimit = monthlyCharacterCapForTier(tier, normalized.characterLimitOverride);
  const charactersUsed = normalized.charactersUsed;
  return {
    period: normalized.period,
    periodKind: "utc-month",
    tier: normalizeElevenlabsTtsTier(tier),
    charactersUsed,
    characterLimit,
    charactersRemaining: Math.max(0, characterLimit - charactersUsed),
    requestCount: normalized.requestCount,
    nextResetAt: nextUtcMonthStartIso(now),
    lastGeneratedAt: normalized.lastGeneratedAt,
    lastGenerationCharacters: normalized.lastGenerationCharacters
  };
}

export function evaluateElevenlabsTtsQuota(usage = {}, characters = 0, { tier = "free", now = Date.now() } = {}) {
  const normalized = normalizeElevenlabsTtsUsage(usage, now);
  const publicUsage = publicElevenlabsTtsUsage(normalized, { tier, now });
  const needed = Math.max(0, Math.floor(Number(characters || 0)));
  if (needed > publicUsage.charactersRemaining) {
    return {
      ok: false,
      reason: "monthly-character-quota",
      usage: normalized,
      publicUsage,
      needed,
      remaining: publicUsage.charactersRemaining
    };
  }
  return {
    ok: true,
    usage: normalized,
    publicUsage,
    needed,
    remaining: publicUsage.charactersRemaining
  };
}

export function recordElevenlabsTtsUsage(usage = {}, characters = 0, { tier = "free", now = Date.now() } = {}) {
  const decision = evaluateElevenlabsTtsQuota(usage, characters, { tier, now });
  if (!decision.ok) return decision;
  const next = {
    ...decision.usage,
    charactersUsed: decision.usage.charactersUsed + decision.needed,
    requestCount: decision.usage.requestCount + 1,
    lastGeneratedAt: new Date(now).toISOString(),
    lastGenerationCharacters: decision.needed,
    updatedAt: new Date(now).toISOString()
  };
  return {
    ok: true,
    usage: next,
    publicUsage: publicElevenlabsTtsUsage(next, { tier, now }),
    needed: decision.needed,
    remaining: Math.max(0, decision.publicUsage.characterLimit - next.charactersUsed)
  };
}

export function refundElevenlabsTtsUsage(usage = {}, characters = 0, now = Date.now()) {
  const normalized = normalizeElevenlabsTtsUsage(usage, now);
  const refund = Math.max(0, Math.floor(Number(characters || 0)));
  return {
    ...normalized,
    charactersUsed: Math.max(0, normalized.charactersUsed - refund),
    requestCount: Math.max(0, normalized.requestCount - 1),
    updatedAt: new Date(now).toISOString()
  };
}
