// OAuth callback pages must escape provider error_description and exchange errors.
// Local source check only. Does not start OAuth, change state handling, or call a provider.
// Run from the repository root: node --test oauth-callback-html.contract.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const server = readFileSync(new URL("./server.mjs", import.meta.url), "utf8");

function block(source, start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.ok(startAt > 0 && endAt > startAt, "source block not found: " + start);
  return source.slice(startAt, endAt);
}

const ctx = vm.createContext({});
vm.runInContext(block(server, "function escapeHtml(value)", "const pricingPresentationSchemaVersion"), ctx);

const providers = ["Threads", "X", "TikTok", "Pinterest", "Etsy", "Shopify", "Twitch", "Canva", "YouTube", "Instagram", "Meta"];

test("escapeHtml neutralizes markup in a provider error payload", () => {
  const raw = `"><img src=x onerror=alert(1)> & it's a <script>`;
  const escaped = ctx.escapeHtml(raw);
  assert.equal(escaped.includes("<"), false);
  assert.equal(escaped.includes(">"), false);
  assert.match(escaped, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(escaped, /&quot;/);
  assert.match(escaped, /&#39;/);
  assert.match(escaped, /&amp;/);
  assert.equal(ctx.escapeHtml(null), "");
  assert.equal(ctx.escapeHtml(undefined), "");
});

test("provider error_description and exchange failures are escaped on callback pages", () => {
  for (const name of providers) {
    assert.ok(
      server.includes(`<h1>${name} connection stopped</h1><p>\${escapeHtml(error)}</p>`),
      name + " callback must escape the provider error"
    );
  }
  assert.match(
    server,
    /<p>\$\{escapeHtml\(exchangeError \? exchangeError\.message : "Add the Instagram app secret and retry\."\)\}<\/p>/
  );
  assert.match(
    server,
    /<p>\$\{escapeHtml\(exchangeError \? exchangeError\.message : "Add the Meta app secret and retry\."\)\}<\/p>/
  );
  assert.doesNotMatch(server, /connection stopped<\/h1><p>\$\{error\}<\/p>/);
  assert.doesNotMatch(server, /could not complete token exchange yet\.<\/p><p>\$\{exchangeError/);
});

test("oauth state rejection logic is unchanged by the escaping fix", () => {
  for (const name of ["Threads", "X", "TikTok", "Pinterest", "Etsy", "Shopify", "Twitch", "Canva", "YouTube", "Instagram", "Meta"]) {
    assert.match(server, new RegExp(`<h1>${name} OAuth state rejected</h1>`));
  }
  const stateBlock = block(server, "function consumeOAuthState(", "async function oauthStartSession(");
  assert.match(stateBlock, /OAuth state was not issued by this backend or was already used/);
  assert.match(stateBlock, /OAuth state expired/);
  assert.doesNotMatch(stateBlock, /escapeHtml/);
});
