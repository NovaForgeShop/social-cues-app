import assert from "node:assert/strict";
import test from "node:test";

import {
  createHeyGenApiClient,
  normalizeHeyGenApiResult,
  normalizeHeyGenIdentity,
  safeHeyGenUrl,
  sanitizeHeyGenApiError
} from "./heygen-api-client.mjs";
import { HEYGEN_API_BASE } from "./heygen-integration.mjs";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function apiFixture() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    calls.push({
      url: target.href,
      path: target.pathname,
      method: init.method || "GET",
      headers: { ...(init.headers || {}) },
      body: typeof init.body === "string" ? init.body : ""
    });
    assert.equal(target.origin, HEYGEN_API_BASE);
    assert.equal(init.headers.Authorization, "Bearer fixture-access-token");
    if (target.pathname === "/v3/users/me") {
      return jsonResponse({ data: { username: "heygen-user-1", email: "creator@example.com", first_name: "Fixture", last_name: "Creator", billing_type: "subscription", wallet: { remaining_balance: 19 } } });
    }
    if (target.pathname === "/v3/video-agents" && init.method === "POST") {
      return jsonResponse({ data: { session_id: "session-video-r48", status: "generating", video_id: null } });
    }
    if (target.pathname === "/v3/videos" && init.method === "POST") {
      return jsonResponse({ data: { video_id: "video-avatar-r48", status: "processing" } });
    }
    if (target.pathname === "/v3/video-translations" && init.method === "POST") {
      return jsonResponse({ data: { video_translation_id: "translate-r48", status: "pending" } });
    }
    if (target.pathname === "/v3/lipsyncs" && init.method === "POST") {
      return jsonResponse({ data: { lipsync_id: "lipsync-r48", status: "pending" } });
    }
    if (target.pathname === "/v3/filler-word-removals" && init.method === "POST") {
      return jsonResponse({ data: { filler_word_removal_id: "filler-r48", status: "pending" } });
    }
    if (target.pathname === "/v3/ai-clipping" && init.method === "POST") {
      return jsonResponse({ data: { ai_clipping_id: "clip-job-r48" } }, 202);
    }
    if (target.pathname === "/v3/ai-clipping/clip-job-r48" && init.method === "GET") {
      return jsonResponse({
        data: {
          id: "clip-job-r48",
          status: "completed",
          progress: 100,
          clips: [{
            id: "clip-1",
            status: "completed",
            title: "Pricing moment",
            duration_seconds: 28,
            virality_score: 87,
            aspect_ratio: "portrait",
            video_url: "https://files.heygen.ai/clip-1.mp4?token=presigned",
            thumbnail_url: "https://files.heygen.ai/clip-1.jpg?token=presigned"
          }]
        }
      });
    }
    if (target.pathname === "/v3/ai-clipping" && init.method === "GET") {
      return jsonResponse({ data: [], has_more: false, next_token: null });
    }
    if (target.pathname === "/v3/assets" && init.method === "POST") {
      return jsonResponse({ data: { asset_id: "asset-r48" } });
    }
    if (target.pathname === "/v3/voices") return jsonResponse({ data: [{ voice_id: "voice-1" }] });
    if (target.pathname === "/v3/brand-kits") return jsonResponse({ data: [{ brand_kit_id: "kit-1" }] });
    if (target.pathname === "/v3/brand-glossaries") return jsonResponse({ data: [{ brand_glossary_id: "glossary-1" }] });
    throw new Error(`Unexpected HeyGen URL ${target.href}`);
  };
  return { calls, client: createHeyGenApiClient({ accessToken: "fixture-access-token", fetchImpl }) };
}

test("REST client verifies current-user identity with a Bearer token", async () => {
  const fixture = apiFixture();
  const current = await fixture.client.getCurrentUser();
  assert.equal(current.identity.accountId, "heygen-user-1");
  assert.equal(current.identity.displayName, "Fixture Creator");
  assert.equal(current.identity.credits.remaining, 19);
  assert.equal(fixture.calls[0].path, "/v3/users/me");
});

test("REST client posts nested v3 bodies and Idempotency-Key values", async () => {
  const fixture = apiFixture();
  const created = await fixture.client.callAction("prompt_to_video", {
    prompt: "Create a product walkthrough",
    brandKitId: "kit-1",
    files: [{ type: "url", url: "https://cdn.example.com/deck.pdf" }],
    operationId: "operation-r48"
  });
  assert.equal(created.outcome.status, "processing");
  assert.equal(created.outcome.sessionId, "session-video-r48");
  const agentCall = fixture.calls.find(call => call.path === "/v3/video-agents");
  assert.equal(agentCall.headers["Idempotency-Key"], "operation-r48");
  assert.deepEqual(JSON.parse(agentCall.body).files, [{ type: "url", url: "https://cdn.example.com/deck.pdf" }]);

  const avatar = await fixture.client.callAction("avatar_video", {
    prompt: "Hello from Social Cues",
    avatarId: "avatar-1",
    voiceId: "voice-1",
    engine: { type: "avatar_iv" }
  });
  assert.equal(avatar.outcome.providerJobId, "video-avatar-r48");
  assert.equal(JSON.parse(fixture.calls.find(call => call.path === "/v3/videos").body).type, "avatar");

  await fixture.client.callAction("translate_video", {
    sourceUrl: "https://cdn.example.com/source.mp4",
    outputLanguages: ["Spanish (Spain)", "English"],
    glossaryId: "glossary-1"
  });
  const translation = JSON.parse(fixture.calls.find(call => call.path === "/v3/video-translations").body);
  assert.deepEqual(translation.output_languages, ["Spanish (Spain)", "English"]);
  assert.equal(translation.brand_glossary_id, "glossary-1");
  assert.deepEqual(translation.video, { type: "url", url: "https://cdn.example.com/source.mp4" });

  await fixture.client.callAction("replace_audio", {
    video: { type: "asset_id", asset_id: "video-asset-1" },
    audio: { type: "url", url: "https://cdn.example.com/voice.mp3" }
  });
  await fixture.client.callAction("remove_fillers", { sourceUrl: "https://cdn.example.com/source.mp4" });
  await fixture.client.callAction("upload_asset", { sourceUrl: "https://cdn.example.com/source.mp4", operationId: "upload-r48" });
});

test("AI Clipping create and poll preserve virality scores and pre-signed previews", async () => {
  const fixture = apiFixture();
  const created = await fixture.client.callAction("ai_clipping", {
    sourceUrl: "https://cdn.example.com/interview.mp4",
    title: "Founder interview",
    aspectRatio: "portrait",
    durationTypes: ["30", "60"],
    captions: false,
    prompt: "Pull the pricing moments.",
    operationId: "clip-r48"
  });
  assert.equal(created.outcome.providerJobId, "clip-job-r48");
  const body = JSON.parse(fixture.calls.find(call => call.path === "/v3/ai-clipping" && call.method === "POST").body);
  assert.equal(body.output_settings.aspect_ratio, "portrait");
  assert.deepEqual(body.output_settings.duration_types, ["30", "60"]);
  assert.equal(body.output_settings.captions, false);

  const polled = await fixture.client.callAction("job_status", {
    providerJobId: "clip-job-r48",
    sourceAction: "ai_clipping"
  });
  assert.equal(polled.outcome.status, "completed");
  assert.equal(polled.outcome.viralityScore, 87);
  assert.equal(polled.outcome.previewUrl, "https://files.heygen.ai/clip-1.mp4?token=presigned");
  assert.equal(polled.outcome.clips[0].thumbnailUrl, "https://files.heygen.ai/clip-1.jpg?token=presigned");
});

test("preview sanitizer keeps HeyGen CDN query strings and rejects arbitrary hosts", () => {
  assert.equal(safeHeyGenUrl("https://files.heygen.ai/video.mp4?token=abc"), "https://files.heygen.ai/video.mp4?token=abc");
  assert.equal(safeHeyGenUrl("https://resource.heygen.com/video.mp4?Expires=1"), "https://resource.heygen.com/video.mp4?Expires=1");
  assert.equal(safeHeyGenUrl("https://evil.example/video.mp4"), null);
  assert.equal(safeHeyGenUrl("https://files.heygen.ai/video.mp4#secret"), null);
  assert.equal(safeHeyGenUrl("http://files.heygen.ai/video.mp4"), null);
});

test("REST client refuses endpoint confusion, nested overflow, and missing clipping sources", async () => {
  assert.throws(() => createHeyGenApiClient({ accessToken: "token", endpoint: "https://api.heygen.com.evil.example", fetchImpl: async () => null }), error => error.code === "api_endpoint_invalid");
  const fixture = apiFixture();
  await assert.rejects(fixture.client.callAction("browser_navigate", { url: "https://example.com" }), error => error.code === "api_action_unsupported");
  await assert.rejects(fixture.client.callAction("prompt_to_video", { url: "https://example.com" }), error => error.code === "api_arguments_invalid");
  await assert.rejects(fixture.client.callAction("ai_clipping", { aspectRatio: "portrait" }), error => error.code === "api_required_argument_missing");
  await assert.rejects(fixture.client.callAction("ai_clipping", { sourceUrl: "https://cdn.example.com/a.mp4", aspectRatio: "portrait", durationTypes: ["15"] }), error => error.code === "api_arguments_invalid");
});

test("identity and media normalization expose only bounded safe fields", () => {
  assert.throws(() => normalizeHeyGenIdentity({ data: { username: "https://not-an-id.example" } }), error => error.code === "api_identity_unverified");
  const outcome = normalizeHeyGenApiResult({
    data: {
      status: "completed",
      video_id: "video-1",
      video_url: "https://evil.example/video.mp4",
      failure_message: "done\u0000now"
    }
  });
  assert.equal(outcome.previewUrl, null);
  assert.equal(outcome.message, "done now");
  const secret = "fixture-provider-secret";
  const failure = sanitizeHeyGenApiError(new Error(secret));
  assert.equal(JSON.stringify(failure).includes(secret), false);
  assert.deepEqual(failure, { ok: false, code: "api_unavailable", error: "HeyGen REST API is unavailable.", status: 503 });
});
