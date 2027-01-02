import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  createHeyGenOAuthClient,
  createHeyGenOAuthStateManager,
  createHeyGenPkce,
  sanitizeHeyGenOAuthError
} from "./heygen-oauth-client.mjs";
import {
  HEYGEN_OAUTH_AUTHORIZE_URL,
  HEYGEN_OAUTH_CALLBACK,
  HEYGEN_OAUTH_REFRESH_URL,
  HEYGEN_OAUTH_REVOKE_URL,
  HEYGEN_OAUTH_TOKEN_URL,
  heyGenRestOAuthMetadata
} from "./heygen-integration.mjs";

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function oauthFixture() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", headers: { ...(init.headers || {}) }, body: String(init.body || "") });
    if (String(url) === HEYGEN_OAUTH_TOKEN_URL || String(url) === HEYGEN_OAUTH_REFRESH_URL) {
      return jsonResponse({ access_token: "access-fixture-token", refresh_token: "refresh-fixture-token", token_type: "Bearer", expires_in: 3600, scope: "openid profile email" });
    }
    if (String(url) === HEYGEN_OAUTH_REVOKE_URL) return new Response(null, { status: 204 });
    throw new Error(`Unexpected fixture URL: ${url}`);
  };
  return { calls, client: createHeyGenOAuthClient({ fetchImpl }) };
}

test("REST OAuth uses fixed PKCE endpoints and never requires a client secret", async () => {
  const fixture = oauthFixture();
  const metadata = await fixture.client.discover();
  assert.equal(metadata.resource, "https://api.heygen.com");
  assert.equal(metadata.authorizationEndpoint, HEYGEN_OAUTH_AUTHORIZE_URL);
  assert.equal(metadata.tokenEndpoint, HEYGEN_OAUTH_TOKEN_URL);
  assert.equal(fixture.calls.length, 0);

  const pkce = createHeyGenPkce({ randomBytes: size => Buffer.alloc(size, 7) });
  assert.equal(pkce.method, "S256");
  assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(pkce.challenge, crypto.createHash("sha256").update(pkce.verifier).digest("base64url"));
  const authorizationUrl = new URL(fixture.client.authorizationUrl(metadata, {
    clientId: "client-r48",
    state: "signed-state",
    codeChallenge: pkce.challenge
  }));
  assert.equal(authorizationUrl.origin, "https://app.heygen.com");
  assert.equal(authorizationUrl.pathname, "/oauth/authorize");
  assert.equal(authorizationUrl.searchParams.get("redirect_uri"), HEYGEN_OAUTH_CALLBACK);
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorizationUrl.searchParams.get("response_type"), "code");
  assert.equal(authorizationUrl.searchParams.get("resource"), null);
});

test("OAuth exchange, refresh, and revocation use only injected transport", async () => {
  const fixture = oauthFixture();
  const metadata = await fixture.client.discover();
  const verifier = createHeyGenPkce().verifier;
  const token = await fixture.client.exchangeCode(metadata, {
    code: "fixture-code",
    verifier,
    clientId: "client-r48"
  });
  assert.equal(token.accessToken, "access-fixture-token");
  const exchange = fixture.calls.find(call => call.url === HEYGEN_OAUTH_TOKEN_URL);
  assert.match(exchange.body, /grant_type=authorization_code/);
  assert.match(exchange.body, /code_verifier=/);
  assert.match(exchange.body, /client_id=client-r48/);
  assert.equal(exchange.headers.Authorization, undefined);

  await fixture.client.refresh(metadata, {
    refreshToken: token.refreshToken,
    clientId: "client-r48"
  });
  const refresh = fixture.calls.find(call => call.url === HEYGEN_OAUTH_REFRESH_URL);
  assert.match(refresh.body, /grant_type=refresh_token/);
  assert.match(refresh.body, /client_id=client-r48/);

  const revoked = await fixture.client.revoke(metadata, { token: token.accessToken, clientId: "client-r48" });
  assert.deepEqual(revoked, { attempted: true, state: "remote_revocation_confirmed" });
});

test("opaque OAuth state is single-use, expiring, and bound to user plus workspace", () => {
  let now = Date.parse("2026-09-13T12:00:00Z");
  const ledger = [];
  const manager = createHeyGenOAuthStateManager({
    secret: "state-secret-for-heygen-r48",
    clock: () => now,
    randomBytes: size => Buffer.alloc(size, 3),
    protectVerifier: value => ({ sealed: Buffer.from(String(value)).toString("base64url") }),
    unprotectVerifier: value => Buffer.from(value.sealed, "base64url").toString("utf8")
  });
  const metadata = heyGenRestOAuthMetadata();
  const state = manager.issue(ledger, { actorId: "user-a", workspaceId: "workspace-a", verifier: "v".repeat(64), metadata });
  assert.match(state, /^state-[A-Za-z0-9_-]+$/);
  assert.equal(state.includes("user-a"), false);
  assert.equal(state.includes("v".repeat(64)), false);
  assert.equal(ledger.length, 1);
  assert.equal(JSON.stringify(ledger).includes("v".repeat(64)), false);
  assert.throws(() => manager.consume(ledger, { state, actorId: "user-b", workspaceId: "workspace-a" }), error => error.code === "oauth_state_owner_mismatch");
  assert.equal(ledger.length, 1);
  const consumed = manager.consume(ledger, { state, actorId: "user-a", workspaceId: "workspace-a" });
  assert.equal(consumed.verifier, "v".repeat(64));
  assert.equal(ledger.length, 0);
  assert.throws(() => manager.consume(ledger, { state, actorId: "user-a", workspaceId: "workspace-a" }), error => error.code === "oauth_state_replayed");

  const expiringState = manager.issue(ledger, { actorId: "user-a", workspaceId: "workspace-a", verifier: "z".repeat(64), metadata });
  now += 11 * 60 * 1000;
  assert.throws(() => manager.consume(ledger, { state: expiringState, actorId: "user-a", workspaceId: "workspace-a" }), error => error.code === "oauth_state_expired");
  assert.equal(ledger.length, 0);
});

test("token responses reject empty, HTML, and unbounded expiry without leaking the body", async () => {
  async function exchange(body, status = 200) {
    const fetchImpl = async () => new Response(body, { status, headers: { "content-type": typeof body === "string" && body.startsWith("<") ? "text/html" : "application/json" } });
    const client = createHeyGenOAuthClient({ fetchImpl });
    return client.exchangeCode(heyGenRestOAuthMetadata(), { code: "fixture-code", verifier: "v".repeat(64), clientId: "client-r48" });
  }
  await assert.rejects(exchange(""), error => error.code === "oauth_token_response_invalid");
  await assert.rejects(exchange("<html><script>alert(1)</script></html>"), error => error.code === "oauth_token_response_invalid" && !error.message.includes("<script"));
  await assert.rejects(exchange("not-json"), error => error.code === "oauth_token_response_invalid");
  for (const expires of [0, -5, 30 * 24 * 60 * 60 + 1, "3600000"]) {
    await assert.rejects(
      exchange(JSON.stringify({ access_token: "access", token_type: "Bearer", expires_in: expires })),
      error => error.code === "oauth_token_expiry_invalid"
    );
  }
  const bounded = await exchange(JSON.stringify({ access_token: "access", refresh_token: "refresh", token_type: "Bearer", expires_in: 3600 }));
  assert.equal(bounded.expiresIn, 3600);
});

test("unexpected OAuth failures are sanitized without credential material", () => {
  const secret = "do-not-expose-this-token";
  const failure = sanitizeHeyGenOAuthError(new Error(secret));
  assert.deepEqual(failure, { ok: false, code: "heygen_oauth_unavailable", error: "HeyGen OAuth is temporarily unavailable.", status: 503 });
  assert.equal(JSON.stringify(failure).includes(secret), false);
});
