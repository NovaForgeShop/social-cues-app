// UI and public-route contract for the Social Cues workflow upgrade.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.dirname(fileURLToPath(import.meta.url));

function availablePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const selected = typeof address === "object" && address ? address.port : 0;
      probe.close(error => error ? reject(error) : resolve(selected));
    });
  });
}

async function waitForServer(base, child, output) {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited before startup\n${output()}`);
    try {
      const health = await fetch(`${base}/health`);
      if (health.ok) return;
    } catch {
      // still starting
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start\n${output()}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 4000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("dashboard is the Audience Cue Engine home and loads Signal Score on open", async () => {
  const appHtml = await readFile(path.join(root, "social-cues-app.html"), "utf8");
  const dashboard = appHtml.slice(appHtml.indexOf('<section id="dashboard"'), appHtml.indexOf('<section id="onboarding"'));
  assert.match(dashboard, /id="signalScoreCard"/);
  assert.match(dashboard, /Signal Score/);
  assert.match(dashboard, /What your audience is asking/);
  assert.match(dashboard, /What sold this week/);
  assert.match(dashboard, /id="dashboardCommerceDigest"/);
  assert.match(dashboard, /Act on this cue/);
  assert.match(appHtml, /if \(view === "dashboard" \|\| view === "growth"\) \{ loadOpenaiUsage\(\); loadSignalScore\(\); \}/);
  assert.match(appHtml, /authedFetch\("\/api\/intelligence\/signal-score"\)/);
});

test("7-day audience digest renders questions, themes, replies, and platform breakdown", async () => {
  const appHtml = await readFile(path.join(root, "social-cues-app.html"), "utf8");
  assert.match(appHtml, /id="dashboardAudienceDigest"/);
  assert.match(appHtml, /id="audienceDigest"/);
  assert.match(appHtml, /function renderAudienceDigest/);
  assert.match(appHtml, /audienceQuestions/);
  assert.match(appHtml, /repeatedTerms/);
  assert.match(appHtml, /providerBreakdown/);
  assert.match(appHtml, /replyNeeded/);
  assert.match(appHtml, /Draft a post answering this/);
  assert.match(appHtml, /Set up Comment-to-DM/);
  assert.match(appHtml, /data-digest-action="review_replies"/);
});

test("Draft this post opens Quick post and allows text-only drafts on text-capable platforms", async () => {
  const appHtml = await readFile(path.join(root, "social-cues-app.html"), "utf8");
  const cueFn = appHtml.slice(appHtml.indexOf("function actOnAudienceCue"), appHtml.indexOf("function renderAudienceBrief"));
  assert.match(cueFn, /setStudioMode\("post"\)/);
  assert.match(appHtml, /textOnlyQuickPostPlatformIds = new Set\(\["bluesky", "mastodon", "x", "threads", "facebook", "linkedin"\]\)/);
  assert.match(appHtml, /quickPostMediaKind\(file\) \|\| "text"/);
  assert.match(appHtml, /kind === "text"/);
  const prepareFn = appHtml.slice(appHtml.indexOf("async function prepareQuickPost"), appHtml.indexOf("async function createRawVideoRenderJob"));
  assert.doesNotMatch(prepareFn, /Choose media first[\s\S]{0,80}if \(!file \|\| !kind\)/);
  assert.match(prepareFn, /Text post is ready for approval/);
});

test("Bluesky handle and Mastodon server inputs append OAuth query parameters", async () => {
  const appHtml = await readFile(path.join(root, "social-cues-app.html"), "utf8");
  assert.match(appHtml, /data-bluesky-handle/);
  assert.match(appHtml, /Your handle, e\.g\. you\.bsky\.social/);
  assert.match(appHtml, /data-mastodon-server/);
  assert.match(appHtml, /Your server, e\.g\. mastodon\.social/);
  assert.match(appHtml, /params\.set\("handle", handle/);
  assert.match(appHtml, /params\.set\("instance", instance/);
  assert.match(appHtml, /handle=\$\{encodeURIComponent\(handle/);
  assert.match(appHtml, /instance=\$\{encodeURIComponent\(instance/);
});

test("light-theme active nav uses high-contrast text", async () => {
  const appHtml = await readFile(path.join(root, "social-cues-app.html"), "utf8");
  assert.match(appHtml, /html\[data-theme="light"\] \.nav button\.active \{\s*color: var\(--text\);/);
  assert.doesNotMatch(appHtml, /@media \(max-width: 1120px\) \{[\s\S]*?\.nav span:last-child, \.campaigns-small \{ display: none; \}/);
  assert.match(appHtml, /aria-label="Approvals"/);
});

test("TikTok privacy selector requires an explicit user choice", async () => {
  const appHtml = await readFile(path.join(root, "social-cues-app.html"), "utf8");
  assert.match(appHtml, /id="quickPostTikTokPrivacySelect"/);
  assert.match(appHtml, /<option value="">Choose privacy level…<\/option>/);
  assert.match(appHtml, /Public to everyone/);
  assert.match(appHtml, /Mutual follow friends/);
  assert.match(appHtml, /Only me/);
  assert.match(appHtml, /privacyLevel: row\.platformId === "tiktok"/);
  const selectBlock = appHtml.slice(appHtml.indexOf('id="quickPostTikTokPrivacySelect"'), appHtml.indexOf('id="quickPostTikTokPrivacySelect"') + 500);
  assert.doesNotMatch(selectBlock, /<option value="SELF_ONLY" selected/);
  assert.doesNotMatch(selectBlock, /<option value="PUBLIC_TO_EVERYONE" selected/);
});

test("public data-deletion, privacy, and terms pages return readable HTML", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-ui-upgrade-"));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      SOCIAL_CUES_DATA_DIR: dataDir,
      AUTH_SESSION_SECRET: "ui-workflow-upgrade-session-secret",
      OAUTH_TOKEN_ENCRYPTION_KEY: "ui-workflow-upgrade-encryption-key"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  try {
    await waitForServer(base, child, () => output);
    const deletion = await fetch(`${base}/data-deletion`);
    const deletionHtml = await deletion.text();
    assert.equal(deletion.status, 200);
    assert.match(deletion.headers.get("content-type") || "", /text\/html/);
    assert.match(deletionHtml, /Delete your Social Cues data/);
    assert.match(deletionHtml, /\/api\/meta\/data-deletion/);
    assert.match(deletionHtml, /href="\/privacy"/);
    assert.match(deletionHtml, /href="\/pricing"/);

    const status = await fetch(`${base}/data-deletion-status`);
    assert.equal(status.status, 200);
    assert.match(await status.text(), /Data deletion status/);

    const privacy = await fetch(`${base}/privacy`);
    const privacyHtml = await privacy.text();
    assert.equal(privacy.status, 200);
    assert.match(privacyHtml, /<title>Privacy Policy — Social Cues<\/title>/);
    assert.match(privacyHtml, /href="\/"/);
    assert.match(privacyHtml, /href="\/pricing"/);
    assert.match(privacyHtml, /href="\/data-deletion"/);
    assert.match(privacyHtml, /OpenAI/);
    assert.match(privacyHtml, /ElevenLabs/);
    assert.match(privacyHtml, /Bluesky/);
    assert.match(privacyHtml, /Mastodon/);
    assert.match(privacyHtml, /WooCommerce/);
    assert.match(privacyHtml, /OpusClip/);

    const terms = await fetch(`${base}/terms`);
    const termsHtml = await terms.text();
    assert.equal(terms.status, 200);
    assert.match(termsHtml, /<title>Terms of Service — Social Cues<\/title>/);
    assert.match(termsHtml, /href="\/"/);
    assert.match(termsHtml, /href="\/pricing"/);
    assert.match(termsHtml, /href="\/data-deletion"/);
    assert.match(termsHtml, /Social Cues Terms of Service/);
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Comment-to-DM saves create new rules and Edit updates only the targeted rule", async () => {
  const appHtml = await readFile(path.join(root, "social-cues-app.html"), "utf8");
  assert.match(appHtml, /id="cancelCommentToDmEdit"/);
  assert.match(appHtml, /function resetCommentToDmForm/);
  const saveFn = appHtml.slice(appHtml.indexOf("async function saveCommentToDmRule"), appHtml.indexOf("async function previewCommentToDmRule"));
  assert.match(saveFn, /resetCommentToDmForm\(\)/);
  assert.doesNotMatch(saveFn, /editingCommentToDmRuleId = payload\.rule\?\.id/);
  const payloadFn = appHtml.slice(appHtml.indexOf("function commentToDmRulePayload"), appHtml.indexOf("function syncCommentToDmEditControls"));
  assert.match(payloadFn, /editingCommentToDmRuleId/);
  assert.match(payloadFn, /clean\(rule\.name\) === name/);

  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-comment-to-dm-ui-"));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      SOCIAL_CUES_DATA_DIR: dataDir,
      AUTH_PROVIDER: "alpha-local",
      AUTH_SESSION_SECRET: "ui-workflow-upgrade-session-secret",
      OAUTH_TOKEN_ENCRYPTION_KEY: "ui-workflow-upgrade-encryption-key"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const browser = await chromium.launch({
    executablePath: "/usr/bin/google-chrome",
    args: ["--no-sandbox", "--disable-dev-shm-usage"]
  });
  try {
    await waitForServer(base, child, () => output);
    const email = `mr.barton+comment-to-dm-ui-${Date.now()}@socialcuesapp.com`;
    const page = await browser.newPage();
    await page.goto(`${base}/app`, { waitUntil: "domcontentloaded" });
    await page.click("#createAccountButton");
    await page.fill("#loginNameInput", "Comment DM Tester");
    await page.fill("#loginEmailInput", email);
    await page.fill("#loginPasswordInput", "test-password-2026");
    await page.click("#createAccountButton");
    await page.waitForSelector("#completeOnboarding", { timeout: 15000 });
    await page.fill("#businessNameInput", "Comment DM Brand");
    await page.fill("#purposeInput", "Reply to audience questions");
    await page.click("#completeOnboarding");
    await page.waitForSelector("#nav button[data-view='responses']", { timeout: 15000 });
    await page.click("#nav button[data-view='responses']");
    await page.waitForSelector("#commentToDmName", { timeout: 10000 });

    async function fillRule({ name, keywords, template }) {
      await page.fill("#commentToDmName", name);
      await page.fill("#commentToDmKeywords", keywords);
      await page.fill("#commentToDmTemplate", template);
    }

    await fillRule({ name: "Rule Alpha", keywords: "alpha", template: "Alpha reply" });
    await page.click("#saveCommentToDmRule");
    await page.waitForFunction(() => document.querySelector("#commentToDmRuleList")?.textContent?.includes("Rule Alpha"));
    assert.equal(await page.inputValue("#commentToDmName"), "");
    assert.equal(await page.locator("#cancelCommentToDmEdit").isHidden(), true);

    await fillRule({ name: "Rule Beta", keywords: "beta", template: "Beta reply" });
    await page.click("#saveCommentToDmRule");
    await page.waitForFunction(() => {
      const text = document.querySelector("#commentToDmRuleList")?.textContent || "";
      return text.includes("Rule Alpha") && text.includes("Rule Beta");
    });

    const afterCreate = await page.evaluate(async () => {
      const response = await fetch("/api/comment-to-dm/rules", { credentials: "same-origin" });
      return response.json();
    });
    assert.deepEqual((afterCreate.rules || []).map(rule => rule.name).sort(), ["Rule Alpha", "Rule Beta"]);

    const alphaId = afterCreate.rules.find(rule => rule.name === "Rule Alpha")?.id;
    await page.click(`[data-comment-to-dm-edit="${alphaId}"]`);
    await page.waitForSelector("#cancelCommentToDmEdit:not(.hidden)");
    assert.equal(await page.inputValue("#commentToDmName"), "Rule Alpha");
    await page.fill("#commentToDmKeywords", "alpha-updated");
    await page.click("#saveCommentToDmRule");
    await page.waitForFunction(() => document.querySelector("#commentToDmResult")?.textContent?.includes("Saved Rule Alpha"));

    const afterEdit = await page.evaluate(async () => {
      const response = await fetch("/api/comment-to-dm/rules", { credentials: "same-origin" });
      return response.json();
    });
    assert.equal(afterEdit.rules.length, 2);
    assert.deepEqual(afterEdit.rules.find(rule => rule.name === "Rule Alpha")?.keywords, ["alpha-updated"]);
    assert.deepEqual(afterEdit.rules.find(rule => rule.name === "Rule Beta")?.keywords, ["beta"]);
    assert.equal(await page.locator("#cancelCommentToDmEdit").isHidden(), true);

    await fillRule({ name: "Rule Gamma", keywords: "gamma", template: "Gamma reply" });
    await page.click("#saveCommentToDmRule");
    await page.waitForFunction(() => {
      const text = document.querySelector("#commentToDmRuleList")?.textContent || "";
      return text.includes("Rule Alpha") && text.includes("Rule Beta") && text.includes("Rule Gamma");
    });
    const afterGamma = await page.evaluate(async () => {
      const response = await fetch("/api/comment-to-dm/rules", { credentials: "same-origin" });
      return response.json();
    });
    assert.deepEqual((afterGamma.rules || []).map(rule => rule.name).sort(), ["Rule Alpha", "Rule Beta", "Rule Gamma"]);
  } finally {
    await browser.close();
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  }
});
