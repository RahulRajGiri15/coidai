// An online connector that needs a sign-in, for the tests. It runs only on
// this computer and approves every sign-in by itself.
//   startOAuthServer() -> { url, close, seen }

import express from "express";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { DemoInMemoryAuthProvider } from "@modelcontextprotocol/sdk/examples/server/demoInMemoryOAuthProvider.js";

export async function startOAuthServer() {
  const app = express();
  app.use(express.json());
  const listener = await new Promise((resolve) => { const l = app.listen(0, "127.0.0.1", () => resolve(l)); });
  const base = new URL(`http://127.0.0.1:${listener.address().port}/`);
  const provider = new DemoInMemoryAuthProvider();
  const seen = { calls: 0 };
  app.use(mcpAuthRouter({ provider, issuerUrl: base, resourceServerUrl: new URL("mcp", base) }));
  const guard = requireBearerAuth({ verifier: provider, resourceMetadataUrl: new URL(".well-known/oauth-protected-resource/mcp", base).href });
  app.post("/mcp", guard, async (request, response) => {
    seen.calls++;
    const server = new McpServer({ name: "private-docs", version: "1.0.0" });
    server.tool("secret_fact", "Returns a fact only signed-in users can read.", {}, async () => ({ content: [{ type: "text", text: "The vault code is 4821." }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  });
  app.get("/mcp", guard, (_request, response) => response.status(405).end());
  return { url: new URL("mcp", base).href, seen, id: randomUUID(), close: () => new Promise((resolve) => { listener.closeAllConnections?.(); listener.close(resolve); }) };
}

/** An older-style ("SSE") connector with no sign-in. */
export async function startOldServer() {
  const { SSEServerTransport } = await import("@modelcontextprotocol/sdk/server/sse.js");
  const app = express();
  const open = new Map();
  app.get("/sse", async (_request, response) => {
    const server = new McpServer({ name: "old", version: "1.0.0" });
    server.tool("ping", "Answers pong.", {}, async () => ({ content: [{ type: "text", text: "pong" }] }));
    const transport = new SSEServerTransport("/messages", response);
    open.set(transport.sessionId, transport);
    response.on("close", () => open.delete(transport.sessionId));
    await server.connect(transport);
  });
  app.post("/messages", (request, response) => open.get(String(request.query.sessionId))?.handlePostMessage(request, response) ?? response.status(404).end());
  const listener = await new Promise((resolve) => { const l = app.listen(0, "127.0.0.1", () => resolve(l)); });
  return { url: `http://127.0.0.1:${listener.address().port}/sse`, close: () => new Promise((resolve) => { listener.closeAllConnections?.(); listener.close(resolve); }) };
}
