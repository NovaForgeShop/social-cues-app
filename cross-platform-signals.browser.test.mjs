// Browser coverage for the Dashboard commerce card and cross-platform digest breakdown.
// Run from the repository root: node --test cross-platform-signals.browser.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

const root = path.dirname(new URL(import.meta.url).pathname);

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

test("Dashboard shows the commerce card and Bluesky/Mastodon/Instagram digest breakdown", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cross-platform-signals-browser-"));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      SOCIAL_CUES_DATA_DIR: dataDir,
      AUTH_SESSION_SECRET: "cross-platform-browser-session-secret",
      OAUTH_TOKEN_ENCRYPTION_KEY: "cross-platform-browser-encryption-key"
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
    const email = `barton.cory.m+signals-browser-${Date.now()}@gmail.com`;
    const page = await browser.newPage();
    await page.goto(`${base}/app`, { waitUntil: "domcontentloaded" });
    await page.click("#createAccountButton");
    await page.fill("#loginNameInput", "Signal Browser");
    await page.fill("#loginEmailInput", email);
    await page.fill("#loginPasswordInput", "test-password-2026");
    await page.click("#createAccountButton");
    await page.waitForSelector("#completeOnboarding", { timeout: 15000 });
    await page.fill("#businessNameInput", "Signal Brand");
    await page.fill("#purposeInput", "See what sold and what people asked");
    await page.click("#completeOnboarding");
    await page.waitForSelector("#dashboardCommerceDigest", { timeout: 15000 });

    await stopChild(child);
    const modelPath = path.join(dataDir, "model.json");
    const document = JSON.parse(await readFile(modelPath, "utf8"));
    const workspaceId = Object.keys(document.workspaces || {})[0];
    const observedAt = new Date().toISOString();
    document.workspaces[workspaceId].content.responseEvents = [
      { id: "ig-1", provider: "instagram", platform: "instagram", providerEventId: "ig-1", status: "unread", body: "How much does this cost?", body_text: "How much does this cost?", observedAt, observed_at: observedAt },
      { id: "bsky-1", provider: "bluesky", platform: "bluesky", providerEventId: "bsky-1", status: "unread", body: "Where is the checkout link?", body_text: "Where is the checkout link?", observedAt, observed_at: observedAt },
      { id: "masto-1", provider: "mastodon", platform: "mastodon", providerEventId: "masto-1", status: "unread", body: "Loved the launch", body_text: "Loved the launch", observedAt, observed_at: observedAt }
    ];
    document.workspaces[workspaceId].content.commerceDigest = {
      windowDays: 7,
      stores: [{ platform: "woocommerce", currency: "USD", orders7d: 3, revenue7d: 120, prevOrders7d: 1, prevRevenue7d: 40 }],
      topProducts: [{ platform: "woocommerce", name: "Starter Kit", units: 3, revenue: 120 }],
      memberships: { activePatrons: 0, newPatrons7d: 0, cancelled7d: 0 },
      observedAt
    };
    const ownerUserId = document.workspaces[workspaceId].ownerUserId || document.shared?.workspaces?.find(row => row.id === workspaceId)?.ownerUserId;
    document.workspaces[workspaceId].content.connectedAccounts = [
      ...(document.workspaces[workspaceId].content.connectedAccounts || []),
      {
        id: "acct-woo-signals-browser",
        platform: "woocommerce",
        oauthProvider: "woocommerce",
        providerAccountId: "https://woo-signals.example.test",
        storeUrl: "https://woo-signals.example.test",
        name: "Signal Woo",
        status: "connected",
        connectedAt: observedAt,
        credential: "synthetic-woo-consumer-key",
        refreshCredential: "synthetic-woo-consumer-secret",
        ownerUserId,
        workspaceId
      }
    ];
    const entry = document.workspaces[workspaceId];
    const canonical = value => {
      if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
      if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
    };
    const contentHash = createHash("sha256").update(canonical(entry.content)).digest("hex");
    for (const receipt of Object.values(entry.receipts || {})) {
      if (receipt.revision === entry.revision) receipt.contentHash = contentHash;
    }
    await writeFile(modelPath, `${JSON.stringify(document)}\n`);

    const restarted = spawn(process.execPath, ["server.mjs"], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        AUTH_PROVIDER: "alpha-local",
        SUPABASE_ENABLED: "false",
        SOCIAL_CUES_DATA_DIR: dataDir,
        AUTH_SESSION_SECRET: "cross-platform-browser-session-secret",
        OAUTH_TOKEN_ENCRYPTION_KEY: "cross-platform-browser-encryption-key"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    restarted.stdout.on("data", chunk => { output += chunk; });
    restarted.stderr.on("data", chunk => { output += chunk; });
    await waitForServer(base, restarted, () => output);

    await page.goto(`${base}/app`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#dashboardCommerceDigest", { timeout: 15000 });
    await page.waitForFunction(() => {
      const commerce = document.querySelector("#dashboardCommerceDigest")?.textContent || "";
      const digest = document.querySelector("#dashboardAudienceDigest")?.textContent || "";
      return commerce.includes("Starter Kit") && digest.includes("Instagram") && digest.includes("Bluesky") && digest.includes("Mastodon");
    }, { timeout: 15000 });

    const commerceText = await page.locator("#dashboardCommerceDigest").innerText();
    const digestText = await page.locator("#dashboardAudienceDigest").innerText();
    assert.match(commerceText, /Starter Kit/);
    assert.match(commerceText, /Draft a post/);
    assert.match(digestText, /Instagram/);
    assert.match(digestText, /Bluesky/);
    assert.match(digestText, /Mastodon/);
    assert.equal(commerceText.includes("<"), false);
    await stopChild(restarted);
  } catch (error) {
    await stopChild(child);
    throw error;
  } finally {
    await browser.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
