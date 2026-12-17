// Result -> draft privacy acceptance tests (local synthetic only; no network, no real data).
// Run from the repository root: node --test result-to-draft-privacy.contract.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("./social-cues-app.html", import.meta.url), "utf8");
const server = readFileSync(new URL("./server.mjs", import.meta.url), "utf8");
const block = (source, start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a > 0 && b > a, "source block not found: " + start);
  return source.slice(a, b);
};

const claimFlagInputs = [];
const ctx = vm.createContext({
  URL,
  model: { onboarding: { website: "" } },
  uid: (prefix = "id") => prefix + "-synthetic-" + (ctx.__n = (ctx.__n || 0) + 1),
  clone: value => JSON.parse(JSON.stringify(value)),
  platformVideoSpec: () => ({ approach: "synthetic" }),
  videoHashtags: () => [],
  claimFlags: text => { claimFlagInputs.push(text); return []; }
});
vm.runInContext(block(html, "// Posting pack: pure projection", "// End posting pack pure helpers."), ctx);
vm.runInContext(block(html, "// Manual proof: pure validation", "// End manual proof pure helpers."), ctx);
vm.runInContext(block(html, "// Self-launch evidence: pure selected-record projection", "// End self-launch evidence pure helpers."), ctx);
vm.runInContext(block(html, "function buildCampaignFromIdea(", "function createCampaignFromIdea("), ctx);
vm.runInContext(block(html, "function buildSelfLaunchDraft(", "async function createSelfLaunchCampaign("), ctx);

// Distinct sentinels per private field so a leak names its source.
const S = {
  note: "PRIVATE-NOTE-SENTINEL-7f3",
  id: "SRC-ID-SENTINEL-91a",
  url: "https://example.test/URL-SENTINEL-c42",
  postedAt: "2026-09-01T09:31:07-04:00",
  observedAt: "2026-09-02T11:22:33-04:00",
  campaignId: "CAMPAIGN-ID-SENTINEL-d55",
  variantId: "VARIANT-ID-SENTINEL-e66"
};
const proof = [
  { id: S.id, source: "manual", schemaVersion: "social-cues.manual-proof.v1", type: "observed-result",
    campaignId: S.campaignId, variantId: S.variantId, platform: "facebook",
    postedUrl: S.url, postedAt: S.postedAt, postedTimezone: "-04:00",
    metric: "Synthetic views", metricValue: 12, observedAt: S.observedAt, observedTimezone: "-04:00",
    note: S.note, createdAt: "2026-09-02T15:00:00Z", updatedAt: "2026-09-02T15:00:00Z" }
];
const platforms = [
  { id: "facebook", name: "Facebook", tags: [], bestTime: "", fit: "", connector: undefined },
  { id: "linkedin", name: "LinkedIn", tags: [], bestTime: "", fit: "", connector: undefined },
  { id: "reddit", name: "Reddit", tags: [], bestTime: "", fit: "", connector: undefined }
];
const sentinels = Object.values(S);
const leaks = value => { const raw = typeof value === "string" ? value : JSON.stringify(value);
  return sentinels.filter(item => raw.includes(item)); };
const preview = () => {
  const snapshot = JSON.parse(JSON.stringify(ctx.buildSelfLaunchEvidence(proof, [S.id], "2026-09-06T21:00:00Z")));
  return { snapshot, text: ctx.selfLaunchEvidenceText(snapshot), platforms: JSON.parse(JSON.stringify(platforms)) };
};
const draftWithoutEvidence = campaign => { const { evidenceSnapshot, ...rest } = campaign; return rest; };
const reload = value => JSON.parse(JSON.stringify(value));

test("private Results surfaces still show every selected fact (preview and saved inspector)", () => {
  const p = preview();
  for (const item of [S.note, S.id, S.url, S.postedAt, S.observedAt]) {
    assert.ok(p.text.includes(item), "preview keeps " + item);
    assert.ok(ctx.savedEvidenceView(p.snapshot).text.includes(item), "saved inspector keeps " + item);
  }
});

test("created draft caption, brief and claim-check input carry no private evidence", () => {
  claimFlagInputs.length = 0;
  const campaign = JSON.parse(JSON.stringify(ctx.buildSelfLaunchDraft(preview())));
  assert.deepEqual(leaks(campaign.brief), [], "brief must not contain evidence");
  for (const variant of campaign.variants) {
    assert.deepEqual(leaks(variant.copy), [], variant.platform + " caption must not contain evidence");
    assert.ok(variant.copy.trim().length > 0, "caption is non-empty and editable");
    assert.equal(variant.status, "draft");
    assert.ok(!("approvedAt" in variant) && !("queuedAt" in variant));
  }
  assert.deepEqual(leaks(draftWithoutEvidence(campaign)), [], "nothing outside evidenceSnapshot carries a sentinel");
  assert.deepEqual(leaks(claimFlagInputs), [], "claim check runs on the caption, not the evidence");
});

test("analysis provenance stays intact on the draft (exact frozen snapshot)", () => {
  const p = preview();
  const campaign = reload(ctx.buildSelfLaunchDraft(p));
  assert.deepEqual(campaign.evidenceSnapshot, p.snapshot);
  assert.ok(ctx.savedEvidenceView(campaign.evidenceSnapshot).text.includes(S.note));
});

test("caption is neutral: independent of record contents", () => {
  const a = preview(), b = preview();
  b.snapshot.records[0].note = "DIFFERENT"; b.snapshot.records[0].postedUrl = "https://example.test/other";
  assert.equal(typeof ctx.selfLaunchDraftCaption, "function");
  assert.equal(ctx.selfLaunchDraftCaption(a.snapshot), ctx.selfLaunchDraftCaption(b.snapshot));
  assert.deepEqual(leaks(ctx.selfLaunchDraftCaption(a.snapshot)), []);
});

test("copy action source copies variant.copy, which is now evidence-free", () => {
  assert.match(html, /navigator\.clipboard\.writeText\(variant\.copy\)/);
  const campaign = reload(ctx.buildSelfLaunchDraft(preview()));
  assert.ok(campaign.variants.every(variant => leaks(variant.copy).length === 0));
});

test("server publish fallback uses copy then campaign.brief, so both must be clean", () => {
  assert.match(block(server, "function variantPublishText(", "function variantMediaUrl("),
    /variant\.copy \|\| item\.variant\.message \|\| item\.campaign\.brief/);
  const campaign = reload(ctx.buildSelfLaunchDraft(preview()));
  assert.deepEqual(leaks(campaign.brief), []);
});

test("posting pack: unapproved draft exports nothing; queue count stays zero", () => {
  const campaign = reload(ctx.buildSelfLaunchDraft(preview()));
  const pack = ctx.buildPostingPack(campaign);
  assert.equal(pack.posts.length, 0);
  assert.ok(campaign.variants.every(variant => !["approved", "queued"].includes(variant.status)));
});

test("posting pack: one eligible synthetic approval exports no private evidence, before and after reload", () => {
  // Authorized local fixture: operator approval is simulated on a copy; no account, provider or network.
  for (const campaign of [reload(ctx.buildSelfLaunchDraft(preview())), reload(reload(ctx.buildSelfLaunchDraft(preview())))]) {
    campaign.variants[0].status = "approved";
    const pack = ctx.buildPostingPack(campaign);
    assert.equal(pack.posts.length, 1);
    assert.deepEqual(leaks(pack.markdown), [], "markdown export");
    assert.deepEqual(leaks(pack.csv), [], "csv export");
    assert.deepEqual(leaks(pack.posts), [], "posts projection");
    assert.ok(ctx.savedEvidenceView(campaign.evidenceSnapshot).text.includes(S.id), "provenance still private-viewable");
  }
});

test("builder stays pure: no save, fetch, approval or rewrite of existing campaigns", () => {
  const source = block(html, "function buildSelfLaunchDraft(", "async function createSelfLaunchCampaign(");
  assert.doesNotMatch(source, /saveModel\(|fetch\(|model\.campaigns|approved|queued|publish/);
  assert.match(source, /evidenceSnapshot = clone\(preview\.snapshot\)/);
});

test("OpenAI campaign input receives the brief projection, which carries no private evidence", () => {
  const generation = block(server, 'name: "social_cues_platform_variants"', 'name: "social_cues_audience_brief"');
  assert.match(generation, /brief: String\(campaign\?\.brief \|\| ""\)\.slice\(0, 8000\)/);
  assert.doesNotMatch(generation, /evidenceSnapshot|postedUrl|sourceRecordId|postedAt|operator note/i);
  const campaign = reload(ctx.buildSelfLaunchDraft(preview()));
  assert.deepEqual(leaks(String(campaign.brief || "").slice(0, 8000)), [], "OpenAI brief slice");
  assert.match(html, /\/api\/generate\/platform-variants/);
});
