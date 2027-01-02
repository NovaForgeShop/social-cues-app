// Friendly OAuth cancel/deny recovery pages.
// Starts a local Social Cues server only. Does not call a live provider.
// Run from the repository root: node --test oauth-cancel-recovery.contract.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const providers = [
  ["threads", "Threads"],
  ["x", "X"],
  ["tiktok", "TikTok"],
  ["pinterest", "Pinterest"],
  ["etsy", "Etsy"],
  ["shopify", "Shopify"],
  ["twitch", "Twitch"],
  ["canva", "Canva"],
  ["youtube", "YouTube"],
  ["instagram", "Instagram"],
  ["meta", "Facebook"],
  ["linkedin", "LinkedIn"],
  ["patreon", "Patreon"],
  ["discord", "Discord"],
  ["bluesky", "Bluesky"],
  ["mastodon", "Mastodon"]
];

function availablePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(address.port));
    });
  });
}

async function waitForHealth(base) {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error("local server did not become healthy");
}

test("cancelled OAuth callbacks use plain language and a retry path", async () => {
  const port = await availablePort();
  const dataDir = await mkdtemp(path.join(tmpdir(), "social-cues-oauth-cancel-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      PORT: String(port),
      AUTH_PROVIDER: "alpha-local",
      SUPABASE_ENABLED: "false",
      AUTH_SESSION_SECRET: "oauth-cancel-recovery-session-secret",
      SOCIAL_CUES_DATA_DIR: dataDir,
      NODE_ENV: "test"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(base);
    for (const [provider, label] of providers) {
      const response = await fetch(`${base}/api/oauth/${provider}/callback?error=access_denied&error_description=${encodeURIComponent("Permissions error")}`);
      const text = await response.text();
      assert.equal(response.status === 200 || response.status === 400, true, `${provider} status ${response.status}: ${text}`);
      assert.doesNotMatch(text, /access_denied/);
      assert.doesNotMatch(text, /Permissions error/);
      assert.doesNotMatch(text, /state rejected/i);
      assert.match(text, new RegExp(`${label} wasn(?:'|&#39;)t connected`));
      assert.match(text, /\/app\?view=accounts/);
      assert.match(text, /oauth_status=cancelled/);
      assert.match(text, new RegExp(`Try connecting ${label} again`));
    }
  } finally {
    child.kill("SIGTERM");
    await rm(dataDir, { recursive: true, force: true });
  }
});
