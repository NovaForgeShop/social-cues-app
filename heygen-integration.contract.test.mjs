import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  HEYGEN_API_BASE,
  HEYGEN_MEDIA_ACTIONS,
  HEYGEN_OAUTH_CALLBACK,
  classifyHeyGenTools,
  heyGenIntakeProjection,
  heyGenReadiness,
  heyGenRestCapabilities,
  resolveHeyGenConfiguration
} from "./heygen-integration.mjs";
import {
  MOVE_METERING_CONFIGURATION,
  PRICING_CONFIGURATION
} from "./pricing-packaging.mjs";

const approvedEnv = {
  HEYGEN_API_BASE,
  HEYGEN_INTEGRATION_MODE: "rest-oauth",
  HEYGEN_DOMAIN_WHITELISTED: "true",
  HEYGEN_OAUTH_CLIENT_ID: "client-r48"
};

function connectedAccount(credits = { available: true, remaining: 42 }) {
  return {
    platform: "heygen",
    oauthProvider: "heygen",
    providerAccountId: "heygen-user-1",
    status: "connected",
    tokenStored: true,
    profile: {
      credits,
      oauthMetadata: { issuer: "https://app.heygen.com" }
    }
  };
}

test("configuration is approval-first, fixed-origin, and fail-closed", () => {
  const pending = resolveHeyGenConfiguration({});
  assert.equal(pending.safeReadiness.state, "domain_approval_pending");
  assert.equal(pending.safeReadiness.readyToDiscover, false);
  assert.equal(pending.safeReadiness.callbackUrl, HEYGEN_OAUTH_CALLBACK);
  assert.equal(pending.safeReadiness.socialCuesResellsCredits, false);
  assert.equal(pending.safeReadiness.oauthClientType, "unavailable");

  const approved = resolveHeyGenConfiguration(approvedEnv);
  assert.equal(approved.safeReadiness.state, "oauth_ready");
  assert.equal(approved.safeReadiness.readyToDiscover, true);
  assert.equal(approved.safeReadiness.endpoint, HEYGEN_API_BASE);
  assert.equal(approved.safeReadiness.integrationMode, "rest-oauth");
  assert.equal(approved.safeReadiness.oauthClientType, "public-pkce");

  const wrongEndpoint = resolveHeyGenConfiguration({ ...approvedEnv, HEYGEN_API_BASE: "https://api.heygen.com.evil.example" });
  assert.equal(wrongEndpoint.safeReadiness.state, "api_endpoint_invalid");
  assert.equal(wrongEndpoint.safeReadiness.endpoint, null);

  const wrongMode = resolveHeyGenConfiguration({ ...approvedEnv, HEYGEN_INTEGRATION_MODE: "direct-api" });
  assert.equal(wrongMode.safeReadiness.state, "integration_mode_invalid");

  const hostedWithoutEncryption = resolveHeyGenConfiguration({ ...approvedEnv, VERCEL: "1" });
  assert.equal(hostedWithoutEncryption.safeReadiness.state, "token_encryption_missing");
  assert.equal(hostedWithoutEncryption.safeReadiness.secureTokenStorage, false);

  const missingClient = resolveHeyGenConfiguration({ HEYGEN_DOMAIN_WHITELISTED: "true" });
  assert.equal(missingClient.safeReadiness.state, "oauth_registration_pending");
});

test("REST capabilities include generation, translation, upload, and AI Clipping", () => {
  const capabilities = heyGenRestCapabilities();
  assert.equal(capabilities.some(item => item.id === "current_user" && item.toolName === "get_v3_users_me"), true);
  assert.equal(capabilities.some(item => item.id === "ai_clipping" && item.mutates), true);
  assert.equal(HEYGEN_MEDIA_ACTIONS.includes("current_user"), false);
  assert.equal(HEYGEN_MEDIA_ACTIONS.includes("session_resources"), false);
  assert.equal(HEYGEN_MEDIA_ACTIONS.includes("prompt_to_video"), true);
  assert.equal(HEYGEN_MEDIA_ACTIONS.includes("ai_clipping"), true);
  assert.equal(HEYGEN_MEDIA_ACTIONS.includes("upload_asset"), true);
  assert.deepEqual(classifyHeyGenTools([]).map(item => item.id), capabilities.map(item => item.id));
});

test("readiness distinguishes OAuth, credits, REST actions, and durable persistence", () => {
  const configuration = resolveHeyGenConfiguration(approvedEnv);
  const disconnected = heyGenReadiness({ configuration, account: null, durableRepositoryReady: true });
  assert.equal(disconnected.authenticatedAccount.connected, false);
  assert.equal(disconnected.generation.state, "account_not_connected");
  assert.equal(disconnected.connectRoute, "/api/oauth/heygen/start");

  const held = heyGenReadiness({ configuration, account: connectedAccount(), durableRepositoryReady: false });
  assert.equal(held.oauthDiscovery.verified, true);
  assert.equal(held.credits.available, true);
  assert.equal(held.durableRepository.state, "writes_held");
  assert.equal(held.generation.state, "durable_repository_pending");
  assert.equal(held.generation.ready, false);

  const ready = heyGenReadiness({ configuration, account: connectedAccount(), durableRepositoryReady: true });
  assert.equal(ready.durableRepository.ready, true);
  assert.equal(ready.generation.state, "ready");
  assert.equal(ready.supportedTools.some(item => item.id === "prompt_to_video" && item.mutates), true);
  assert.equal(ready.clipping.ready, true);
  assert.deepEqual(ready.clipping.aspectRatios, ["portrait", "square", "landscape"]);

  const depleted = heyGenReadiness({ configuration, account: connectedAccount({ available: false, remaining: 0 }), durableRepositoryReady: true });
  assert.equal(depleted.generation.state, "credits_depleted");
  assert.equal(depleted.generation.ready, false);
});

test("intake stays unsubmitted until operator legal fields are resolved", () => {
  const intake = heyGenIntakeProjection();
  assert.equal(intake.submissionAuthorized, false);
  assert.equal(intake.fields.length, 6);
  assert.equal(intake.fields.find(item => item.id === "work_email")?.value, "mr.barton@socialcuesapp.com");
  assert.equal(intake.fields.find(item => item.id === "operator_legal_name")?.value, null);
  assert.equal(intake.fields.find(item => item.id === "company_country")?.value, null);
  const description = intake.fields.find(item => item.id === "integration_description")?.value || "";
  assert.match(description, /customers will not handle api keys/i);
  assert.match(description, /REST API OAuth 2\.0/);
  assert.match(description, /https:\/\/socialcuesapp.com\/api\/oauth\/heygen\/callback/);
  assert.match(description, /AI Clipping/);
});

test("pricing and Move policy remain unchanged and HeyGen has no key path", () => {
  assert.deepEqual(PRICING_CONFIGURATION.plans.map(plan => plan.monthlyPriceCents), [5000, 10000, 15000]);
  assert.equal(MOVE_METERING_CONFIGURATION.weights.find(item => item.id === "rendered-video-minute")?.availability, "planned");
  assert.equal(MOVE_METERING_CONFIGURATION.weights.find(item => item.id === "rendered-video-minute")?.meteringStatus, "planned");

  const sourceFiles = [
    "heygen-integration.mjs",
    "heygen-oauth-client.mjs",
    "heygen-api-client.mjs",
    "heygen-media-workflow.mjs",
    "heygen-application.mjs",
    "social-cues-app.html",
    ".env.example"
  ];
  const forbiddenCredentialName = ["HEYGEN", "API", "KEY"].join("_");
  const forbiddenHeader = ["x", "api", "key"].join("-");
  for (const file of sourceFiles) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(source.includes(forbiddenCredentialName), false, `${file} must not expose a provider-key environment path`);
    assert.equal(source.toLowerCase().includes(forbiddenHeader), false, `${file} must not send a provider-key header`);
  }
  assert.equal(fs.readFileSync(new URL("server.mjs", import.meta.url), "utf8").includes(forbiddenCredentialName), false);
});
