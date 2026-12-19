// P1 pre-review hygiene checks for Meta, Instagram, Threads, Pinterest, Twitch, Etsy, and Canva.
// Run from the repository root: node --test p1-review-hygiene.contract.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const serverSource = await readFile(new URL("./server.mjs", import.meta.url), "utf8");
const envExample = await readFile(new URL("./.env.example", import.meta.url), "utf8");

function block(source, start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.ok(startAt >= 0 && endAt > startAt, `source block not found: ${start}`);
  return source.slice(startAt, endAt);
}

test("Meta defaults to Graph API v26.0 and documents WEBHOOK_VERIFY_TOKEN", () => {
  assert.match(serverSource, /const metaApiVersion = process\.env\.META_API_VERSION \|\| "v26\.0"/);
  assert.match(serverSource, /const instagramApiVersion = process\.env\.INSTAGRAM_API_VERSION \|\| metaApiVersion/);
  assert.match(envExample, /^META_API_VERSION=v26\.0$/m);
  assert.match(envExample, /^INSTAGRAM_API_VERSION=v26\.0$/m);
  assert.match(envExample, /^WEBHOOK_VERIFY_TOKEN=$/m);
  assert.doesNotMatch(envExample, /WEBHOOK_VERIFY_TOKEN=.+/);
});

test("Instagram Insights splits profile_views onto metric_type=total_value", () => {
  const plan = block(serverSource, "function instagramInsightsQueryPlan(", "async function fetchInstagramAccountInsights(");
  assert.match(plan, /profile_views/);
  assert.match(plan, /metric_type: "total_value"/);
  const route = block(serverSource, 'url.pathname === "/api/meta/insights/instagram"', 'url.pathname === "/api/meta/instagram/media"');
  assert.match(route, /fetchInstagramAccountInsights/);
  assert.doesNotMatch(route, /instagramAccountGraph\(ig, "\/insights", \{ metric, period \}\)/);
});

test("Instagram media responses fall back when media_url is omitted", () => {
  const normalize = block(serverSource, "function normalizeInstagramMediaItem(", "async function readInstagramMediaItem(");
  assert.match(normalize, /media_url/);
  assert.match(normalize, /thumbnail_url/);
  assert.match(normalize, /permalink/);
  assert.match(normalize, /previewUrl: mediaUrl \|\| thumbnailUrl \|\| permalink \|\| null/);
  assert.match(serverSource, /url\.pathname === "\/api\/meta\/instagram\/media"/);
});

test("Instagram Login signed_request verification accepts the Instagram App Secret", () => {
  const parser = block(serverSource, "function metaSignedRequestSecrets(", "function metaSignedRequestUserId(");
  assert.match(parser, /instagramAppSecret/);
  assert.match(parser, /metaAppSecret/);
  assert.match(serverSource, /function persistMetaSignedRequestDisconnect/);
  assert.match(serverSource, /saveModelForUser\(workspaceModel, user\)/);
  assert.match(serverSource, /source === "instagram"/);
  assert.match(serverSource, /if \(!instagramLoginAccount\(account\)\) return false/);
});

test("default OAuth scopes match the live endpoints for Threads, Pinterest, Twitch, Etsy, and Canva", () => {
  const threads = block(serverSource, "const threadsScopes = [", "const xScopes = envScopeList(");
  assert.deepEqual(
    [...threads.matchAll(/"([^"]+)"/g)].map(match => match[1]),
    ["threads_basic", "threads_content_publish", "threads_manage_insights", "threads_manage_replies", "threads_read_replies", "threads_keyword_search"]
  );

  const pinterest = block(serverSource, "const pinterestScopes = [", "const canvaScopes = [");
  assert.doesNotMatch(pinterest, /ads:read/);
  assert.match(serverSource, /function pinterestPinMediaSource/);
  assert.match(serverSource, /source_type: "video_id"/);
  assert.doesNotMatch(serverSource, /\? "video_url" : "image_url"/);

  const twitch = block(serverSource, "const twitchScopes = [", "const discordScopes = [");
  assert.match(twitch, /moderator:read:followers/);
  assert.doesNotMatch(twitch, /analytics:read:games/);

  const etsy = block(serverSource, "const etsyScopes = [", "const linkedInIdentityScopes = [");
  assert.deepEqual(
    [...etsy.matchAll(/"([^"]+)"/g)].map(match => match[1]),
    ["shops_r", "listings_r", "transactions_r"]
  );

  const canva = block(serverSource, "const canvaScopes = [", "const shopifyScopes = [");
  for (const scope of ["asset:write", "design:content:write", "folder:write", "comment:read", "comment:write"]) {
    assert.doesNotMatch(canva, new RegExp(`"${scope}"`));
  }
  assert.match(serverSource, /const canvaRefreshInFlight = new Map\(\)/);
  assert.match(serverSource, /async function refreshCanvaAccountUnlocked/);
  const refresh = block(serverSource, "async function refreshCanvaAccount(", "async function refreshCanvaAccountUnlocked(");
  assert.match(refresh, /applyCanvaAccountCredentials\(account, refreshed\)/);
  assert.match(refresh, /rejectPending\(error\)/);
  assert.doesNotMatch(refresh, /loadModel\(/);
  const reload = block(serverSource, "async function reloadCanvaAccountCredentials(", "async function refreshCanvaAccount(");
  assert.match(reload, /modelForSession/);
  assert.doesNotMatch(reload, /loadModel\(/);
});

test("Pinterest video detection treats extensionless hosted provider videos as video", () => {
  const helpers = block(serverSource, "function pinterestLooksLikeVideoUrl(", "function shopifyJsonObject(");
  const loaded = new Function(`${helpers}; return { pinterestPinMediaSource, pinterestMediaLooksLikeVideo };`)();
  const hostedVideo = loaded.pinterestPinMediaSource({
    mediaUrl: "https://socialcuesapp.com/api/media/provider/hosted-video-token",
    mediaKind: "video",
    mimeType: "video/mp4"
  });
  assert.equal(hostedVideo.ok, false);
  assert.match(hostedVideo.error, /does not accept source_type video_url/);
  const hostedImage = loaded.pinterestPinMediaSource({
    mediaUrl: "https://socialcuesapp.com/api/media/provider/hosted-image-token",
    mediaKind: "image",
    mimeType: "image/jpeg"
  });
  assert.equal(hostedImage.ok, true);
  assert.equal(hostedImage.media_source.source_type, "image_url");
});
