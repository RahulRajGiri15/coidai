// Tests for connectors (MCP). They start the small sample connector in
// tests/fixtures as a real program; the model is a stand-in.

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { createConnectors, splitCommand, parseEnv, parseHeaders, readSetup, nameFromAddress, ConnectorError, MAX_TOOLS } from "../src/core/connectors.mjs";
import { startOAuthServer, startOldServer } from "./fixtures/oauth-server.mjs";
import { createCore } from "../src/core/core.mjs";
import { MODELS } from "../src/core/catalog.mjs";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-server.mjs");
const NOTES = { name: "Notes", kind: "command", command: `"${process.execPath}" "${fixture}"`, env: "NOTES_OWNER=Sam" };
const tmp = () => mkdtemp(path.join(os.tmpdir(), "coid-conn-"));

test("command lines and settings are read correctly", () => {
  assert.deepEqual(splitCommand(`npx -y "@scope/pkg" --dir 'C:\\My Files\\x'`), ["npx", "-y", "@scope/pkg", "--dir", "C:\\My Files\\x"]);
  assert.deepEqual(splitCommand("  "), []);
  assert.deepEqual(parseEnv("A=1\n# note\n\nKEY_2 = a=b "), { A: "1", KEY_2: "a=b" });
  assert.throws(() => parseEnv("no equals"), ConnectorError);
  assert.throws(() => parseEnv("bad name=1"), ConnectorError);
});

test("a connector is added, lists its tools, runs them and survives a restart", async () => {
  const dir = await tmp();
  const file = path.join(dir, "connectors.json");
  let changes = 0;
  const sealed = [];
  const secrets = { seal: (text) => (sealed.push(text), Buffer.from(text).toString("base64")), open: (text) => Buffer.from(text, "base64").toString() };
  const first = createConnectors({ file, secrets, onChange: () => changes++ });
  await first.load();
  const [notes] = await first.methods["connectors.add"](NOTES);
  assert.equal(notes.state, "ready");
  assert.deepEqual(notes.tools.map((t) => t.name), ["list_notes", "add_note", "whoami", "slow"]);
  assert.deepEqual(notes.settingNames, ["NOTES_OWNER"]);
  assert.ok(changes > 0);
  // The setting's value is not written to disk as plain text, and is never sent to the screen.
  assert.doesNotMatch(await readFile(file, "utf8"), /Sam/);
  assert.doesNotMatch(JSON.stringify(notes), /Sam/);

  const tools = first.tools();
  assert.match(tools[0].name, /^c[0-9a-f]{6}__list_notes$/);
  assert.match(tools[0].description, /^\[Notes\] /);
  const tool = (name) => tools.find((t) => t.connector.tool === name);
  assert.deepEqual(await first.callTool(tool("whoami"), {}), { content: "These notes belong to Sam." });
  assert.match((await first.callTool(tool("add_note"), { text: "Water the plants" })).content, /now 2 notes/);
  assert.deepEqual(await first.callTool(tool("add_note"), {}), { content: "Error: A note needs some text.", failed: "A note needs some text." });

  // Turned off: its tools are not offered; turned on again: they are back.
  await first.methods["connectors.update"]({ id: notes.id, enabled: false });
  assert.deepEqual(first.tools(), []);
  assert.match((await first.callTool(tool("whoami"), {})).content, /not connected/);
  const [back] = await first.methods["connectors.update"]({ id: notes.id, enabled: true, ask: false });
  assert.equal(back.state, "ready");
  assert.equal(first.tools()[0].connector.ask, false);
  await first.close();

  const second = createConnectors({ file, secrets });
  await second.load();
  for (let i = 0; i < 100 && (await second.methods["connectors.list"]())[0].state !== "ready"; i++) await new Promise((r) => setTimeout(r, 50));
  const [again] = await second.methods["connectors.list"]();
  assert.equal(again.state, "ready");
  assert.equal(again.ask, false);
  assert.deepEqual(await second.methods["connectors.remove"]({ id: again.id }), []);
  assert.equal(await readFile(file, "utf8"), "[]");
  await second.close();
  await rm(dir, { recursive: true, force: true });
});

test("bad connectors are refused or reported, never left half-working", async () => {
  const dir = await tmp();
  const connectors = createConnectors({ file: path.join(dir, "c.json") });
  const add = connectors.methods["connectors.add"];
  await assert.rejects(add({ name: "", kind: "command", command: "x" }), /Give the connector a name/);
  await assert.rejects(add({ name: "A", kind: "command", command: "  " }), /Enter the command/);
  await assert.rejects(add({ name: "A", kind: "url", url: "http://example.org/mcp" }), /must start with https/);
  await assert.rejects(add({ name: "A", kind: "url", url: "nonsense" }), /web address/);
  await assert.rejects(add({ name: "A", kind: "other" }), /what kind/);
  await assert.rejects(add({ ...NOTES, env: "oops" }), /NAME=value/);
  assert.deepEqual(await connectors.methods["connectors.list"](), []);

  const [missing] = await add({ name: "Missing", kind: "command", command: "no-such-program-coid-xyz" });
  assert.equal(missing.state, "error");
  assert.ok(missing.error);
  assert.deepEqual(connectors.tools(), []);
  const list = await add({ name: "Not a connector", kind: "command", command: `"${process.execPath}" -e "process.exit(0)"` });
  assert.equal(list[1].state, "error");
  await assert.rejects(connectors.methods["connectors.update"]({ id: "nope", enabled: true }), /does not exist/);
  await connectors.close();
  await rm(dir, { recursive: true, force: true });
});

const encoder = new TextEncoder();
const sse = (events) => new Response(new ReadableStream({ start(c) { events.forEach((e) => c.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`))); c.enqueue(encoder.encode("data: [DONE]\n\n")); c.close(); } }));
const say = (text) => [{ choices: [{ delta: { content: text } }] }];

test("chat: a connector tool is used only after the user allows it", async () => {
  const dataDir = await tmp();
  const model = MODELS[1];
  await mkdir(path.join(dataDir, "models"), { recursive: true });
  await writeFile(path.join(dataDir, "models", model.file), "stand-in");
  const sent = [];
  // The stand-in model asks for the connector's add_note tool, whatever name it was offered under.
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const last = body.messages.at(-1);
    if (last.role === "tool") return sse(say(`Result: ${last.content}`));
    const name = body.tools.find((t) => t.function.name.endsWith("__add_note")).function.name;
    return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: '{"text":"Call the dentist"}' } }] } }] }]);
  };
  const makeRunner = ({ onStatus }) => { let current = null; return { async start({ modelPath }) { current = { modelPath, baseUrl: "http://127.0.0.1:1" }; onStatus({ state: "ready" }); return current; }, async stop() { current = null; }, get current() { return current; } }; };
  const core = await createCore({ dataDir, fetchImpl, makeRunner, hardware: { platform: "win32", arch: "x64", ramGb: 16, gpu: null }, web: { search: async () => assert.fail("no web here") } });
  await core.call("settings.set", { web: false });
  await core.call("engine.start", { modelId: model.id });
  const [notes] = await core.call("connectors.add", NOTES);
  assert.equal(notes.state, "ready");

  const events = [];
  let allow = false;
  core.on((e) => {
    events.push(e);
    if (e.type === "chat.ask") core.call("chat.answer", { id: e.id, allow });
  });
  const ask = async (text) => {
    const chat = await core.call("chats.create");
    const done = new Promise((resolve) => { const off = core.on((e) => { if (e.type === "chat.done" || e.type === "chat.error") { off(); resolve(e); } }); });
    await core.call("chat.send", { chatId: chat.id, text });
    await done;
    return (await core.call("chats.get", { id: chat.id })).messages.at(-1).content;
  };

  assert.match(await ask("Save a note"), /The user did not allow this/);
  const question = events.find((e) => e.type === "chat.ask");
  assert.deepEqual([question.connector, question.tool, question.args], ["Notes", "add_note", { text: "Call the dentist" }]);
  assert.match(sent[0].messages[0].content, /connectors \(Notes\)/);
  assert.equal(sent[0].tools.length, 4); // the connector's tools only: the web is off

  allow = true;
  assert.match(await ask("Save a note"), /Result: Saved\. There are now 2 notes/);

  // With "ask me" off, it runs without a question.
  await core.call("connectors.update", { id: notes.id, ask: false });
  const before = events.filter((e) => e.type === "chat.ask").length;
  assert.match(await ask("Save a note"), /now 3 notes/);
  assert.equal(events.filter((e) => e.type === "chat.ask").length, before);
  assert.deepEqual(events.filter((e) => e.type === "chat.activity").at(-1).activity, { kind: "connector", connector: "Notes", tool: "add_note" });

  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("pasted setups are read in the shapes connector instructions use", () => {
  const entry = { command: "npx", args: ["-y", "@scope/server", "C:\\My Files"], env: { KEY: 42 } };
  const want = [{ name: "files", kind: "command", program: "npx", args: ["-y", "@scope/server", "C:\\My Files"], env: { KEY: "42" } }];
  assert.deepEqual(readSetup(JSON.stringify({ mcpServers: { files: entry } })), want);
  assert.deepEqual(readSetup(JSON.stringify({ servers: { files: entry } })), want);
  assert.deepEqual(readSetup(JSON.stringify({ files: entry })), want);
  assert.deepEqual(readSetup(`"files": ${JSON.stringify(entry)},`), want);
  assert.deepEqual(readSetup(JSON.stringify(entry)), [{ ...want[0], name: "Connector" }]);
  assert.deepEqual(readSetup('{"mcpServers":{"a":{"url":"https://a.example/mcp","headers":{"Authorization":"Bearer x"}},"b":{"type":"http","serverUrl":"https://b.example/mcp"},"junk":{"note":1}}}'), [
    { name: "a", kind: "url", url: "https://a.example/mcp", headers: { Authorization: "Bearer x" } },
    { name: "b", kind: "url", url: "https://b.example/mcp", headers: {} },
  ]);
  for (const bad of ["not json", "[]", "{}", '{"mcpServers":{}}', '{"a":{"args":["x"]}}']) assert.throws(() => readSetup(bad), ConnectorError, bad);
  assert.deepEqual(parseHeaders("Authorization: Bearer a:b\nX-Api-Key=k1\n"), { Authorization: "Bearer a:b", "X-Api-Key": "k1" });
  assert.throws(() => parseHeaders("no separator"), ConnectorError);
});

test("a pasted setup is added; tools can be switched off one by one; too many are capped", async () => {
  const dir = await tmp();
  const connectors = createConnectors({ file: path.join(dir, "c.json") });
  const setup = JSON.stringify({ mcpServers: { Notes: { command: process.execPath, args: [fixture], env: { NOTES_OWNER: "Ana" } } } });
  let list = await connectors.methods["connectors.import"]({ json: setup });
  assert.equal(list[0].state, "ready");
  assert.match(list[0].command, /mcp-server\.mjs/);
  assert.deepEqual(await connectors.callTool(connectors.tools().find((t) => t.connector.tool === "whoami"), {}), { content: "These notes belong to Ana." });

  list = await connectors.methods["connectors.update"]({ id: list[0].id, tool: "slow", on: false });
  assert.deepEqual(list[0].tools.map((t) => [t.name, t.on, t.used]).at(-1), ["slow", false, false]);
  assert.deepEqual(connectors.tools().map((t) => t.connector.tool), ["list_notes", "add_note", "whoami"]);
  list = await connectors.methods["connectors.update"]({ id: list[0].id, tool: "slow", on: true });
  assert.equal(connectors.tools().length, 4);

  // The same setup again gets its own name; past the limit, tools are marked as not in use.
  for (let i = 0; i < 4; i++) list = await connectors.methods["connectors.import"]({ json: setup });
  assert.deepEqual(list.map((c) => c.name), ["Notes", "Notes 2", "Notes 3", "Notes 4", "Notes 5"]);
  assert.equal(connectors.tools().length, MAX_TOOLS);
  assert.equal(list.flatMap((c) => c.tools).filter((t) => t.used).length, MAX_TOOLS);
  assert.ok(list.at(-1).tools.every((t) => t.on && !t.used));
  await connectors.close();
  await rm(dir, { recursive: true, force: true });
});

const until = async (connectors, test, tries = 100) => {
  for (let i = 0; i < tries; i++) {
    const list = await connectors.methods["connectors.list"]();
    if (test(list)) return list;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return connectors.methods["connectors.list"]();
};

test("an online connector that needs a sign-in: the browser opens, and the sign-in is remembered", async () => {
  const dir = await tmp();
  const file = path.join(dir, "c.json");
  const server = await startOAuthServer();
  const opened = [];
  const secrets = { seal: (text) => Buffer.from(text).toString("base64"), open: (text) => Buffer.from(text, "base64").toString() };
  // The stand-in browser: visits the sign-in page, which approves and sends it back to the app.
  const openExternal = async (address) => { opened.push(address); fetch(address).catch(() => {}); };

  const first = createConnectors({ file, secrets, openExternal });
  let list = await first.methods["connectors.add"]({ name: "Docs", kind: "url", url: server.url });
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^http:\/\/127\.0\.0\.1:\d+\/authorize\?.*code_challenge=/);
  list = await until(first, (l) => l[0].state === "ready" || l[0].state === "error");
  assert.deepEqual([list[0].state, list[0].signedIn, list[0].tools.map((t) => t.name)], ["ready", true, ["secret_fact"]]);
  assert.deepEqual(await first.callTool(first.tools()[0], {}), { content: "The vault code is 4821." });
  assert.doesNotMatch(await readFile(file, "utf8"), /access_token|refresh_token/);
  await first.close();

  // After a restart it connects again without the browser.
  const second = createConnectors({ file, secrets, openExternal });
  await second.load();
  list = await until(second, (l) => l[0].state === "ready" || l[0].state === "error" || l[0].state === "signin");
  assert.equal(list[0].state, "ready");
  assert.equal(opened.length, 1);

  // Signed out: it waits for the user instead of opening the browser by itself.
  list = await second.methods["connectors.signout"]({ id: list[0].id });
  assert.deepEqual([list[0].state, list[0].signedIn, opened.length], ["signin", false, 1]);
  assert.deepEqual(second.tools(), []);
  await second.methods["connectors.retry"]({ id: list[0].id });
  list = await until(second, (l) => l[0].state === "ready" || l[0].state === "error");
  assert.deepEqual([list[0].state, opened.length], ["ready", 2]);
  await second.close();

  // A sign-in the user never finishes can be cancelled by removing the connector.
  const third = createConnectors({ file: path.join(dir, "d.json"), openExternal: async () => {} });
  list = await third.methods["connectors.add"]({ name: "Docs", kind: "url", url: server.url });
  assert.equal(list[0].state, "waiting");
  assert.deepEqual(await third.methods["connectors.remove"]({ id: list[0].id }), []);
  await third.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

test("an older-style online connector still connects; a wrong address is reported", async () => {
  const dir = await tmp();
  const server = await startOldServer();
  const connectors = createConnectors({ file: path.join(dir, "c.json") });
  let list = await connectors.methods["connectors.add"]({ name: "Old", kind: "url", url: server.url });
  assert.deepEqual([list[0].state, list[0].tools.map((t) => t.name)], ["ready", ["ping"]]);
  assert.deepEqual(await connectors.callTool(connectors.tools()[0], {}), { content: "pong" });
  list = await connectors.methods["connectors.add"]({ name: "Wrong", kind: "url", url: server.url.replace("/sse", "/nothing") });
  assert.equal(list[1].state, "error");
  assert.match(list[1].error, /No connector was found at that address/);
  await assert.rejects(connectors.methods["connectors.add"]({ name: "X", kind: "url", url: "https://user:pw@example.org/mcp" }), /name or password/);
  await connectors.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

test("remove everything: models, the model program, chats, settings and connectors are deleted", async () => {
  const dataDir = await tmp();
  await mkdir(path.join(dataDir, "models"), { recursive: true });
  await mkdir(path.join(dataDir, "runner", "b1"), { recursive: true });
  await writeFile(path.join(dataDir, "models", MODELS[1].file), "x".repeat(1000));
  await writeFile(path.join(dataDir, "runner", "b1", "program"), "y".repeat(500));
  await writeFile(path.join(dataDir, "keep.txt"), "not ours");
  const core = await createCore({ dataDir, hardware: { platform: "win32", arch: "x64", ramGb: 16, gpu: null }, makeRunner: () => ({ async start() {}, async stop() {}, current: null }) });
  await core.call("chats.create");
  await core.call("settings.set", { web: false });
  await core.call("connectors.add", NOTES);
  const usage = await core.call("data.usage");
  assert.deepEqual([usage.modelBytes, usage.runnerBytes, usage.chats], [1000, 500, 1]);
  await assert.rejects(core.call("data.clear", {}), /Nothing was removed/);
  const events = [];
  core.on((e) => events.push(e.type));
  await core.call("data.clear", { confirm: "remove everything" });
  assert.ok(events.includes("app.quit"));
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual(await readdir(dataDir), ["keep.txt"]);
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("library: entries are well formed, and one is added with a click", async () => {
  const { LIBRARY } = await import("../src/core/connectorLibrary.mjs");
  assert.equal(new Set(LIBRARY.map((e) => e.id)).size, LIBRARY.length);
  for (const entry of LIBRARY) {
    assert.ok(entry.name && entry.about.length <= 60, entry.id);
    if (entry.kind === "url") assert.equal(new URL(entry.url).protocol, "https:", entry.id);
    else assert.ok(entry.program && Array.isArray(entry.args), entry.id);
  }
  // These services only let apps they have approved sign in, so adding them here could never work.
  for (const id of ["figma", "canva", "dropbox", "vercel", "github", "slack", "asana", "box", "hubspot"]) {
    assert.ok(!LIBRARY.some((e) => e.id === id || (e.url && new URL(e.url).hostname.split(".").includes(id))), id);
  }
  const dir = await tmp();
  const server = await startOldServer();
  const picked = [];
  const connectors = createConnectors({ file: path.join(dir, "c.json"), pickFolder: async () => (picked.push(1), null) });
  let library = await connectors.methods["connectors.library"]();
  assert.ok(library.length === LIBRARY.length && library.every((e) => !e.added && !("url" in e)));
  // Files asks for a folder first; closing the picker adds nothing.
  assert.deepEqual(await connectors.methods["connectors.addFromLibrary"]({ id: "files" }), []);
  assert.equal(picked.length, 1);
  await assert.rejects(connectors.methods["connectors.addFromLibrary"]({ id: "nope" }), /not in the library/);
  // An address already added by hand shows as added in the library.
  const entry = LIBRARY.find((e) => e.id === "deepwiki");
  const saved = entry.url;
  entry.url = server.url;
  try {
    const list = await connectors.methods["connectors.addFromLibrary"]({ id: "deepwiki" });
    assert.deepEqual([list[0].name, list[0].state], ["DeepWiki", "ready"]);
    library = await connectors.methods["connectors.library"]();
    assert.deepEqual(library.filter((e) => e.added).map((e) => e.id), ["deepwiki"]);
    assert.equal((await connectors.methods["connectors.addFromLibrary"]({ id: "deepwiki" })).length, 1);
  } finally {
    entry.url = saved;
  }
  await connectors.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

test("one box: an address, a JSON setup or a command are all accepted", async () => {
  assert.deepEqual(["https://mcp.notion.com/mcp", "https://api.acme.co/mcp", "https://acme.example.com/x", "http://localhost:3000/mcp", "nonsense"].map(nameFromAddress), ["Notion", "Acme", "Example", "Localhost", "Connector"]);
  const dir = await tmp();
  const server = await startOldServer();
  const connectors = createConnectors({ file: path.join(dir, "c.json") });
  const addAny = connectors.methods["connectors.addAny"];
  await assert.rejects(addAny({ text: "  " }), /Paste the connector's address/);
  let list = await addAny({ text: ` ${server.url} ` });
  assert.deepEqual([list[0].name, list[0].kind, list[0].state], ["Connector", "url", "ready"]);
  list = await addAny({ text: JSON.stringify({ mcpServers: { Notes: { command: process.execPath, args: [fixture] } } }), name: "My notes" });
  assert.deepEqual([list[1].name, list[1].state], ["My notes", "ready"]);
  list = await addAny({ text: `"${process.execPath}" "${fixture}"` });
  assert.deepEqual([list[2].name, list[2].kind, list[2].state], ["mcp-server.mjs", "command", "ready"]);
  // A bare host gets https:// in front (and fails here only because nothing answers there).
  list = await addAny({ text: "connector.invalid/mcp", name: "Bare" });
  assert.deepEqual([list[3].url, list[3].state], ["https://connector.invalid/mcp", "error"]);
  await connectors.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});
