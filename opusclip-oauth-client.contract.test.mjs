import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  createOpusClipOAuthClient,
  createOpusClipOAuthStateManager,
  createOpusClipPkce,
  sanitizeOpusClipOAuthError
} from "./opusclip-oauth-client.mjs";
import {
  OPUSCLIP_MCP_ENDPOINT,
  OPUSCLIP_OAUTH_CALLBACK,
  resolveOpusClipConfiguration,
  resolveOpusClipMcpUrl
} from "./opusclip-integration.mjs";

const issuer = "https://focused-horizon-38.authkit.app";
const authorizationMetadata = {
  issuer,
  authorization_endpoint: `${issuer}/oauth2/authorize`,
  token_endpoint: `${issuer}/oauth2/token`,
  revocation_endpoint: `${issuer}/oauth2/revoke`,
  registration_endpoint: `${issuer}/oauth2/register`,
  code_challenge_methods_supported: ["S256"],
  scopes_supported: ["openid", "profile", "email", "offline_access"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"]
};

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function oauthFixture({ resource = OPUSCLIP_MCP_ENDPOINT, metadata = authorizationMetadata } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", headers: { ...(init.headers || {}) }, body: String(init.body || "") });
    if (String(url).includes("oauth-protected-resource")) {
      return jsonResponse({ resource, authorization_servers: [issuer] });
    }
    if (String(url).includes("oauth-authorization-server")) return jsonResponse(metadata);
    if (String(url).endsWith("/oauth2/register")) {
      return jsonResponse({ client_id: "dcr-client-opusclip", token_endpoint_auth_method: "none" }, 201);
    }
    if (String(url).endsWith("/oauth2/token")) {
      return jsonResponse({ access_token: "access-fixture-token", refresh_token: "refresh-fixture-token", token_type: "Bearer", expires_in: 3600, scope: "openid offline_access" });
    }
    if (String(url).endsWith("/oauth2/revoke")) return new Response(null, { status: 204 });
    throw new Error(`Unexpected fixture URL: ${url}`);
  };
  return { calls, client: createOpusClipOAuthClient({ fetchImpl }) };
}

test("MCP URL falls back safely and discovery enforces the fixed resource, AuthKit issuer, and PKCE S256", async () => {
  assert.equal(resolveOpusClipMcpUrl(""), OPUSCLIP_MCP_ENDPOINT);
  assert.equal(resolveOpusClipMcpUrl("https://evil.example/mcp"), OPUSCLIP_MCP_ENDPOINT);
  assert.equal(resolveOpusClipConfiguration({ OPUSCLIP_MCP_URL: "https://evil.example/mcp" }).safeReadiness.endpoint, OPUSCLIP_MCP_ENDPOINT);

  const fixture = oauthFixture();
  const metadata = await fixture.client.discover();
  assert.equal(metadata.resource, OPUSCLIP_MCP_ENDPOINT);
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.authorizationEndpoint, `${issuer}/oauth2/authorize`);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.calls[0].url, "https://mcp.opus.pro/.well-known/oauth-protected-resource/mcp");

  const pkce = createOpusClipPkce({ randomBytes: size => Buffer.alloc(size, 7) });
  assert.equal(pkce.method, "S256");
  assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(pkce.challenge, crypto.createHash("sha256").update(pkce.verifier).digest("base64url"));
  const authorizationUrl = new URL(fixture.client.authorizationUrl(metadata, {
    clientId: "client-opusclip",
    state: "signed-state",
    codeChallenge: pkce.challenge,
    scopes: ["openid", "unadvertised"]
  }));
  assert.equal(authorizationUrl.origin, issuer);
  assert.equal(authorizationUrl.searchParams.get("redirect_uri"), OPUSCLIP_OAUTH_CALLBACK);
  assert.equal(authorizationUrl.searchParams.get("resource"), OPUSCLIP_MCP_ENDPOINT);
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorizationUrl.searchParams.get("scope"), "openid");
});

test("Dynamic Client Registration, token exchange, refresh, and revocation use only injected transport", async () => {
  const fixture = oauthFixture();
  const metadata = await fixture.client.discover();
  const registered = await fixture.client.registerClient(metadata, { redirectUri: OPUSCLIP_OAUTH_CALLBACK });
  assert.equal(registered.clientId, "dcr-client-opusclip");
  const registration = fixture.calls.find(call => call.url.endsWith("/oauth2/register"));
  assert.equal(registration.method, "POST");
  assert.match(registration.body, /socialcuesapp.com\/api\/oauth\/opusclip\/callback/);

  const verifier = createOpusClipPkce().verifier;
  const token = await fixture.client.exchangeCode(metadata, {
    code: "fixture-code",
    verifier,
    clientId: registered.clientId
  });
  assert.equal(token.accessToken, "access-fixture-token");
  const exchange = fixture.calls.find(call => call.url.endsWith("/oauth2/token"));
  assert.match(exchange.body, /grant_type=authorization_code/);
  assert.match(exchange.body, /code_verifier=/);
  assert.match(exchange.body, /client_id=dcr-client-opusclip/);

  await fixture.client.refresh(metadata, {
    refreshToken: token.refreshToken,
    clientId: registered.clientId
  });
  const tokenCalls = fixture.calls.filter(call => call.url.endsWith("/oauth2/token"));
  assert.equal(tokenCalls.length, 2);
  assert.match(tokenCalls[1].body, /grant_type=refresh_token/);

  const revoked = await fixture.client.revoke(metadata, { token: token.accessToken, clientId: registered.clientId });
  assert.deepEqual(revoked, { attempted: true, state: "remote_revocation_confirmed" });
});

test("OAuth discovery rejects origin confusion and unsupported metadata", async () => {
  const confusedResource = oauthFixture({ resource: "https://mcp.opus.pro.evil.example/mcp" });
  await assert.rejects(confusedResource.client.discover(), error => error.code === "oauth_metadata_invalid");

  const mixedOrigin = oauthFixture({
    metadata: { ...authorizationMetadata, token_endpoint: "https://tokens.authkit.app/oauth2/token" }
  });
  await assert.rejects(mixedOrigin.client.discover(), error => error.code === "oauth_endpoint_origin_mismatch");

  const noPkce = oauthFixture({
    metadata: { ...authorizationMetadata, code_challenge_methods_supported: ["plain"] }
  });
  await assert.rejects(noPkce.client.discover(), error => error.code === "oauth_pkce_unsupported");
});

test("opaque OAuth state is single-use, expiring, and bound to user plus workspace", () => {
  let now = Date.parse("2026-12-20T12:00:00Z");
  const ledger = [];
  const manager = createOpusClipOAuthStateManager({
    secret: "state-secret-for-opusclip",
    clock: () => now,
    randomBytes: size => Buffer.alloc(size, 3),
    protectVerifier: value => ({ sealed: Buffer.from(String(value)).toString("base64url") }),
    unprotectVerifier: value => Buffer.from(value.sealed, "base64url").toString("utf8")
  });
  const metadata = {
    resource: OPUSCLIP_MCP_ENDPOINT,
    issuer,
    authorizationEndpoint: `${issuer}/oauth2/authorize`,
    tokenEndpoint: `${issuer}/oauth2/token`,
    registrationEndpoint: `${issuer}/oauth2/register`,
    revocationEndpoint: null,
    scopesSupported: [],
    tokenEndpointAuthMethods: []
  };
  const state = manager.issue(ledger, { actorId: "user-a", workspaceId: "workspace-a", verifier: "v".repeat(64), metadata });
  assert.match(state, /^state-[A-Za-z0-9_-]+$/);
  assert.equal(state.includes("user-a"), false);
  assert.throws(() => manager.consume(ledger, { state, actorId: "user-b", workspaceId: "workspace-a" }), error => error.code === "oauth_state_owner_mismatch");
  const consumed = manager.consume(ledger, { state, actorId: "user-a", workspaceId: "workspace-a" });
  assert.equal(consumed.verifier, "v".repeat(64));
  assert.throws(() => manager.consume(ledger, { state, actorId: "user-a", workspaceId: "workspace-a" }), error => error.code === "oauth_state_replayed");

  const expiringState = manager.issue(ledger, { actorId: "user-a", workspaceId: "workspace-a", verifier: "z".repeat(64), metadata });
  now += 11 * 60 * 1000;
  assert.throws(() => manager.consume(ledger, { state: expiringState, actorId: "user-a", workspaceId: "workspace-a" }), error => error.code === "oauth_state_expired");
});

test("token responses reject empty, HTML, and unbounded expiry without leaking the body", async () => {
  async function exchange(body, status = 200) {
    const fetchImpl = async () => new Response(body, { status, headers: { "content-type": typeof body === "string" && body.startsWith("<") ? "text/html" : "application/json" } });
    const client = createOpusClipOAuthClient({ fetchImpl });
    return client.exchangeCode({
      issuer,
      tokenEndpoint: `${issuer}/oauth2/token`,
      tokenEndpointAuthMethods: ["none"]
    }, { code: "fixture-code", verifier: "v".repeat(64), clientId: "client-opusclip" });
  }
  await assert.rejects(exchange(""), error => error.code === "oauth_token_response_invalid");
  await assert.rejects(exchange("<html><script>alert(1)</script></html>"), error => error.code === "oauth_token_response_invalid" && !error.message.includes("<script"));
  for (const expires of [0, -5, 30 * 24 * 60 * 60 + 1, "3600000"]) {
    await assert.rejects(
      exchange(JSON.stringify({ access_token: "access", token_type: "Bearer", expires_in: expires })),
      error => error.code === "oauth_token_expiry_invalid"
    );
  }
  const secret = "do-not-expose-this-token";
  const failure = sanitizeOpusClipOAuthError(new Error(secret));
  assert.equal(JSON.stringify(failure).includes(secret), false);
});
