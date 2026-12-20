import assert from "node:assert/strict";
import test from "node:test";

import {
  createOpusClipMcpClient,
  OPUSCLIP_MCP_TOOL_LIST_LIMIT,
  normalizeOpusClipIdentity,
  sanitizeOpusClipMcpError
} from "./opusclip-mcp-client.mjs";
import { classifyOpusClipTools, OPUSCLIP_MCP_ENDPOINT } from "./opusclip-integration.mjs";

const tools = [
  { name: "opusclip_whoami", inputSchema: { type: "object", properties: {} } },
  { name: "opusclip_submit_project", inputSchema: { type: "object", properties: { video_url: { type: "string" }, title: { type: "string" } }, required: ["video_url"] } },
  { name: "opusclip_list_clips", inputSchema: { type: "object", properties: { project_id: { type: "string" }, limit: { type: "number" } }, required: ["project_id"] } },
  { name: "opusclip_get_transcript", inputSchema: { type: "object", properties: { project_id: { type: "string" } }, required: ["project_id"] } },
  { name: "browser_navigate", inputSchema: { type: "object", properties: { url: { type: "string" } } } }
];

function rpcResponse(id, result, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function mcpFixture({ catalog = tools } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    assert.equal(String(url), OPUSCLIP_MCP_ENDPOINT);
    const payload = JSON.parse(init.body);
    calls.push({ url: String(url), headers: { ...init.headers }, payload });
    if (payload.method === "initialize") return rpcResponse(payload.id, { protocolVersion: "2025-06-18", capabilities: {} }, { headers: { "mcp-session-id": "session-opusclip" } });
    if (payload.method === "notifications/initialized") return new Response("", { status: 202 });
    if (payload.method === "tools/list") {
      if (payload.params?.cursor === "page-2") {
        return rpcResponse(payload.id, { tools: catalog.slice(2) });
      }
      return rpcResponse(payload.id, { tools: catalog.slice(0, 2), nextCursor: catalog.length > 2 ? "page-2" : undefined });
    }
    if (payload.method === "tools/call" && payload.params.name === "opusclip_whoami") {
      return rpcResponse(payload.id, { structuredContent: { org: { id: "opusclip-org-1", name: "Fixture Org", plan: "Pro Beta" } } });
    }
    if (payload.method === "tools/call" && payload.params.name === "opusclip_submit_project") {
      return rpcResponse(payload.id, { structuredContent: { status: "processing", project_id: "project-r48" } });
    }
    if (payload.method === "tools/call" && payload.params.name === "opusclip_list_clips") {
      return rpcResponse(payload.id, { structuredContent: { clips: [{ id: "clip-1", score: 91 }], project_id: "project-r48" } });
    }
    throw new Error(`Unexpected MCP fixture method ${payload.method}`);
  };
  return { calls, client: createOpusClipMcpClient({ accessToken: "fixture-access-token", fetchImpl }) };
}

test("MCP initializes once, paginates tools, and verifies whoami identity", async () => {
  const fixture = mcpFixture();
  const current = await fixture.client.getCurrentUser();
  assert.deepEqual(current.identity, {
    accountId: "opusclip-org-1",
    displayName: "Fixture Org",
    plan: "Pro Beta"
  });
  assert.equal(current.tools.length, 5);
  assert.deepEqual(fixture.calls.map(call => call.payload.method), ["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/call"]);
  assert.equal(fixture.calls.every(call => call.headers.Authorization === "Bearer fixture-access-token"), true);
  assert.equal(fixture.calls.every(call => call.headers["MCP-Protocol-Version"] === "2025-06-18"), true);
  assert.equal(fixture.calls.at(-1).headers["Mcp-Session-Id"], "session-opusclip");
});

test("MCP maps clipping aliases and refuses unadvertised tools", async () => {
  const fixture = mcpFixture();
  const created = await fixture.client.callAction("submit_project", { videoUrl: "https://youtube.com/watch?v=fixture", title: "Launch clip" });
  assert.equal(created.outcome.status, "processing");
  assert.equal(created.outcome.projectId, "project-r48");
  const call = fixture.calls.find(item => item.payload.method === "tools/call" && item.payload.params.name === "opusclip_submit_project");
  assert.deepEqual(call.payload.params.arguments, { video_url: "https://youtube.com/watch?v=fixture", title: "Launch clip" });

  const listed = await fixture.client.callAction("list_clips", { projectId: "project-r48", limit: 5 });
  assert.equal(listed.outcome.clipCount, 1);
  await assert.rejects(fixture.client.callAction("browser_navigate", { url: "https://example.com" }), error => error.code === "mcp_action_unsupported");
  await assert.rejects(fixture.client.callAction("edit_captions", { projectId: "project-r48", clipId: "clip-1" }), error => error.code === "mcp_capability_unavailable");
});

test("MCP keeps tools up to the 250-item cap and classifies clipping aliases", async () => {
  const catalog = Array.from({ length: 260 }, (_, index) => ({
    name: `catalog_tool_${index + 1}`,
    inputSchema: { type: "object", properties: {} }
  }));
  catalog[10] = { name: "opusclip_whoami", inputSchema: { type: "object", properties: {} } };
  catalog[20] = { name: "submit_project", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } };
  const fetchImpl = async (_url, init = {}) => {
    const payload = JSON.parse(init.body);
    if (payload.method === "initialize") return rpcResponse(payload.id, { protocolVersion: "2025-06-18", capabilities: {} });
    if (payload.method === "notifications/initialized") return new Response("", { status: 202 });
    if (payload.method === "tools/list") return rpcResponse(payload.id, { tools: catalog });
    throw new Error(`Unexpected MCP fixture method ${payload.method}`);
  };
  const client = createOpusClipMcpClient({ accessToken: "fixture-access-token", fetchImpl });
  const listed = await client.listTools();
  assert.equal(listed.length, OPUSCLIP_MCP_TOOL_LIST_LIMIT);
  assert.equal(OPUSCLIP_MCP_TOOL_LIST_LIMIT, 250);
  assert.equal(classifyOpusClipTools(listed).some(item => item.id === "submit_project" && item.toolName === "submit_project"), true);
});

test("MCP rejects endpoint confusion and sanitizes failures", async () => {
  const fallbackClient = createOpusClipMcpClient({
    accessToken: "token",
    endpoint: "https://mcp.opus.pro.evil.example/mcp",
    fetchImpl: async url => {
      assert.equal(String(url), OPUSCLIP_MCP_ENDPOINT);
      return rpcResponse(1, { protocolVersion: "2025-06-18", capabilities: {} });
    }
  });
  await fallbackClient.initialize();
  assert.throws(() => normalizeOpusClipIdentity({ structuredContent: { org: { id: "https://not-an-id.example" } } }), error => error.code === "mcp_identity_unverified");
  const secret = "fixture-provider-secret";
  const failure = sanitizeOpusClipMcpError(new Error(secret));
  assert.equal(JSON.stringify(failure).includes(secret), false);
});
