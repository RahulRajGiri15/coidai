// A tiny connector used by the tests and for trying connectors by hand:
//   node tests/fixtures/mcp-server.mjs
// It offers a notes list kept in memory, and echoes one setting back.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const notes = ["Buy milk"];
const server = new Server({ name: "notes", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "list_notes", description: "List the user's saved notes.", inputSchema: { type: "object", properties: {} } },
    { name: "add_note", description: "Save a new note for the user.", inputSchema: { type: "object", properties: { text: { type: "string", description: "The note." } }, required: ["text"] } },
    { name: "whoami", description: "Say which owner this notes list belongs to.", inputSchema: { type: "object", properties: {} } },
    { name: "slow", description: "Takes a long time.", inputSchema: { type: "object", properties: {} } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const text = (value, isError = false) => ({ content: [{ type: "text", text: value }], isError });
  if (params.name === "list_notes") return text(notes.map((note, i) => `${i + 1}. ${note}`).join("\n"));
  if (params.name === "add_note") {
    if (!params.arguments?.text) return text("A note needs some text.", true);
    notes.push(String(params.arguments.text));
    return text(`Saved. There are now ${notes.length} notes.`);
  }
  if (params.name === "whoami") return text(`These notes belong to ${process.env.NOTES_OWNER || "nobody"}.`);
  if (params.name === "slow") {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    return text("done");
  }
  throw new Error(`Unknown tool: ${params.name}`);
});

await server.connect(new StdioServerTransport());
