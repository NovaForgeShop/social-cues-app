// Unit checks for platform-funded ElevenLabs monthly character metering.
// Run from the repository root: node --test elevenlabs-tts-metering.contract.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ELEVENLABS_TTS_MONTHLY_CHARACTER_CAPS,
  emptyElevenlabsTtsUsage,
  evaluateElevenlabsTtsQuota,
  monthlyCharacterCapForTier,
  normalizeElevenlabsTtsTier,
  publicElevenlabsTtsUsage,
  recordElevenlabsTtsUsage,
  retainServerOwnedElevenlabsTtsUsage,
  utcMonthKey,
  workspaceElevenlabsTtsTier
} from "./elevenlabs-tts-metering.mjs";

test("plan-tier defaults cover free, trial, starter, pro, and studio", () => {
  assert.deepEqual(Object.keys(ELEVENLABS_TTS_MONTHLY_CHARACTER_CAPS), ["free", "trial", "starter", "pro", "studio"]);
  assert.equal(monthlyCharacterCapForTier("free"), 2500);
  assert.equal(monthlyCharacterCapForTier("trial"), 10000);
  assert.equal(monthlyCharacterCapForTier("starter"), 25000);
  assert.equal(monthlyCharacterCapForTier("pro"), 100000);
  assert.equal(monthlyCharacterCapForTier("studio"), 250000);
  assert.equal(normalizeElevenlabsTtsTier("business"), "starter");
  assert.equal(normalizeElevenlabsTtsTier("growth"), "pro");
  assert.equal(normalizeElevenlabsTtsTier("agency"), "studio");
  assert.equal(workspaceElevenlabsTtsTier({ entitlement: { access: "owner-full-access", tier: "owner" } }), "studio");
  assert.equal(workspaceElevenlabsTtsTier({ entitlement: { access: "unpaid" } }), "free");
});

test("UTC monthly rollover resets characters without accepting a forged period", () => {
  const january = Date.parse("2026-01-31T23:59:59.000Z");
  const february = Date.parse("2026-02-01T00:00:00.000Z");
  assert.equal(utcMonthKey(january), "2026-01");
  assert.equal(utcMonthKey(february), "2026-02");
  const recorded = recordElevenlabsTtsUsage(emptyElevenlabsTtsUsage(january), 400, { tier: "trial", now: january });
  assert.equal(recorded.ok, true);
  assert.equal(recorded.usage.charactersUsed, 400);
  const rolled = publicElevenlabsTtsUsage(recorded.usage, { tier: "trial", now: february });
  assert.equal(rolled.period, "2026-02");
  assert.equal(rolled.charactersUsed, 0);
  assert.equal(rolled.charactersRemaining, 10000);
});

test("quota enforcement blocks generation that would exceed the monthly cap", () => {
  const now = Date.parse("2026-12-20T05:00:00.000Z");
  const usage = { period: "2026-12", charactersUsed: 2490, requestCount: 3 };
  const blocked = evaluateElevenlabsTtsQuota(usage, 20, { tier: "free", now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.remaining, 10);
  const allowed = recordElevenlabsTtsUsage(usage, 10, { tier: "free", now });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.usage.charactersUsed, 2500);
});

test("browser-supplied usage cannot replace the server-owned meter or quota override", () => {
  const existing = {
    period: "2026-12",
    charactersUsed: 1800,
    requestCount: 4,
    characterLimitOverride: 9000,
    lastGeneratedAt: "2026-12-19T00:00:00.000Z",
    lastGenerationCharacters: 200
  };
  const forged = {
    period: "2026-12",
    charactersUsed: 0,
    requestCount: 0,
    characterLimitOverride: 999999
  };
  const retained = retainServerOwnedElevenlabsTtsUsage(forged, existing, Date.parse("2026-12-20T00:00:00.000Z"));
  assert.equal(retained.charactersUsed, 1800);
  assert.equal(retained.requestCount, 4);
  assert.equal(retained.characterLimitOverride, 9000);
  const emptied = retainServerOwnedElevenlabsTtsUsage(forged, null, Date.parse("2026-12-20T00:00:00.000Z"));
  assert.equal(emptied.charactersUsed, 0);
  assert.equal(emptied.characterLimitOverride, null);
});
