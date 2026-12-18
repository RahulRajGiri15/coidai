// Tests for coding mode: the folder limits, the tools and the agent loop.
// The model is a stand-in that plays a fixed script.

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";

import { openWorkspace, resolveFolder, WorkspaceError } from "../src/core/coding/workspace.mjs";
import { runCodingAgent, fitConversation, syntaxProblem, formatTree } from "../src/core/coding/agent.mjs";
import { createCodingSession } from "../src/core/coding/session.mjs";

async function project(files = { "src/math.js": "export const add = (a, b) => a + b;\n", "README.md": "# Demo\n" }) {
  const base = await mkdtemp(path.join(os.tmpdir(), "coid-code-"));
  const dir = path.join(base, "project");
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(base, "secret.txt"), "outside the project");
  return { base, dir, clean: () => rm(base, { recursive: true, force: true }) };
}

/** A model that answers from a list: tool calls first, then a final text. */
function scripted(turns) {
  const seen = [];
  let n = 0;
  return {
    seen,
    generate: async ({ messages, system }) => {
      seen.push({ system, messages: JSON.parse(JSON.stringify(messages)) });
      const turn = turns[Math.min(n++, turns.length - 1)];
      if (typeof turn === "string") return { message: { role: "assistant", text: turn, toolCalls: [] } };
      return { message: { role: "assistant", text: "", toolCalls: turn.map((call, i) => ({ id: `c${n}-${i}`, ...call })) } };
    },
  };
}

test("folder: a whole disk or the whole user folder is refused", async () => {
  await assert.rejects(resolveFolder(path.parse(os.homedir()).root), /not a whole disk/);
  await assert.rejects(resolveFolder(os.homedir()), /not a whole disk/);
  await assert.rejects(resolveFolder(path.join(os.tmpdir(), "does-not-exist-coid")), /does not exist/);
  await assert.rejects(resolveFolder(""), /Choose a folder/);
});

test("folder: nothing outside it can be read, written or deleted", async () => {
  const { base, dir, clean } = await project();
  const ws = await openWorkspace(dir);
  const outside = path.join(base, "secret.txt");
  // A full path is refused where it names a disk (Windows); elsewhere its leading "/" is read as the project folder, which the next check covers.
  for (const bad of ["../secret.txt", "src/../../secret.txt", ...(process.platform === "win32" ? [outside] : []), "..\\secret.txt", "C:/Windows/win.ini", ".git/config", ".GIT/config", ".Git/hooks/pre-commit", ".git./config", "sub/.git /x", "GIT~1/config", ""]) {
    await assert.rejects(ws.readText(bad), WorkspaceError, `read ${bad}`);
    await assert.rejects(ws.write(bad, "x"), WorkspaceError, `write ${bad}`);
    await assert.rejects(ws.remove(bad), WorkspaceError, `delete ${bad}`);
  }
  assert.equal(await readFile(outside, "utf8"), "outside the project");
  // A path that starts with "/" is read as starting at the project folder, never at the disk.
  assert.equal((await ws.write("/etc/passwd", "x")).rel, "etc/passwd");
  assert.equal(await readFile(path.join(dir, "etc", "passwd"), "utf8"), "x");
  // A link inside the folder that points out of it is not followed.
  let linked = true;
  try {
    await symlink(base, path.join(dir, "way-out"), "junction");
  } catch {
    linked = false; // this system does not allow making links here
  }
  if (linked) {
    await assert.rejects(ws.readText("way-out/secret.txt"), /outside the project folder/);
    await assert.rejects(ws.write("way-out/new.txt", "x"), /outside the project folder/);
    assert.ok(!(await ws.tree()).entries.some((e) => e.path.startsWith("way-out")));
  }
  await clean();
});

test("folder: files can be listed, searched, written, edited and undone", async () => {
  const { dir, clean } = await project({ "src/math.js": "export const add = (a, b) => a + b;\n", "node_modules/x/index.js": "add", "pic.bin": "a\u0000b" });
  const ws = await openWorkspace(dir);
  assert.deepEqual((await ws.tree()).entries.map((e) => e.path), ["src", "src/math.js", "pic.bin"]);
  assert.deepEqual((await ws.search("ADD")).map((h) => h.path), ["src/math.js"]);
  await assert.rejects(ws.readText("pic.bin"), /not a text file/);
  await assert.rejects(ws.readText("src"), /is a folder/);

  await ws.write("src/new/deep.js", "export const x = 1;\n");
  await ws.edit("src/math.js", "a + b", "a + b + 0");
  await assert.rejects(ws.edit("src/math.js", "nope", "x"), /was not found/);
  await ws.write("twice.txt", "aa aa");
  await assert.rejects(ws.edit("twice.txt", "aa", "b"), /appears 2 times/);
  await ws.edit("src/math.js", "+ 0", "$& $1"); // "$" in the new text is kept as written
  assert.match(await readFile(path.join(dir, "src/math.js"), "utf8"), /a \+ b \$& \$1/);
  await ws.remove("src/math.js");
  assert.deepEqual(await ws.changes(), [{ path: "src/math.js", kind: "deleted" }, { path: "src/new/deep.js", kind: "created" }, { path: "twice.txt", kind: "created" }]);

  await ws.undo();
  assert.equal(await readFile(path.join(dir, "src/math.js"), "utf8"), "export const add = (a, b) => a + b;\n");
  await assert.rejects(stat(path.join(dir, "src/new/deep.js")));
  assert.deepEqual(await ws.changes(), []);
  await clean();
});

test("agent: reads, edits and reports; a broken file is flagged to the model", async () => {
  const { dir, clean } = await project();
  const ws = await openWorkspace(dir);
  const model = scripted([
    [{ name: "read_file", args: { path: "src/math.js" } }],
    [{ name: "write_file", args: { path: "src/broken.js", content: "export const = ;" } }, { name: "edit_file", args: { path: "src/math.js", old_text: "a + b", new_text: "a + b // sum" } }],
    [{ name: "nonsense", args: {} }, { name: "read_file", args: { path: "../secret.txt" } }, { name: "read_file", argsError: "Unexpected token", args: {} }],
    "Done: updated the sum.",
  ]);
  const events = [];
  const result = await runCodingAgent({ provider: model, workspace: ws, history: [{ role: "user", text: "tidy up" }], onEvent: (e) => events.push(e) });
  assert.equal(result.text, "Done: updated the sum.");
  assert.equal(result.stopReason, "done");
  assert.match(model.seen[0].system, /src\/math\.js/);
  const results = model.seen[3].messages.filter((m) => m.role === "tool").flatMap((m) => m.results.map((r) => r.content));
  assert.match(results[0], /1\| export const add/);
  assert.match(results[1], /WARNING, the file has a syntax error/);
  assert.match(results[3], /no tool called "nonsense"/);
  assert.match(results[4], /outside the project folder/);
  assert.match(results[5], /not valid JSON/);
  assert.equal(events.filter((e) => e.type === "tool" && !e.ok).length, 3);
  assert.match(await readFile(path.join(dir, "src/math.js"), "utf8"), /\/\/ sum/);
  await clean();
});

test("agent: deleting needs a yes; a loop of the same step is stopped", async () => {
  const { dir, clean } = await project();
  const ws = await openWorkspace(dir);
  const del = [{ name: "delete_file", args: { path: "README.md" } }];
  const refused = await runCodingAgent({ provider: scripted([del, "Left it."]), workspace: ws, history: [{ role: "user", text: "x" }], ask: async () => false });
  assert.equal(refused.text, "Left it.");
  assert.ok(await stat(path.join(dir, "README.md")));
  const asked = [];
  await runCodingAgent({ provider: scripted([del, "Gone."]), workspace: ws, history: [{ role: "user", text: "x" }], ask: async (q) => (asked.push(q), true) });
  assert.deepEqual(asked, [{ kind: "delete", path: "README.md" }]);
  await assert.rejects(stat(path.join(dir, "README.md")));

  const stuck = await runCodingAgent({ provider: scripted([[{ name: "list_files", args: {} }]]), workspace: ws, history: [{ role: "user", text: "x" }] });
  assert.equal(stuck.stopReason, "stuck");
  const silent = await runCodingAgent({ provider: scripted([""]), workspace: ws, history: [{ role: "user", text: "x" }] });
  assert.equal(silent.stopReason, "empty_reply");
  await clean();
});

test("agent: old tool results are shortened so a small model keeps up", () => {
  const big = "x".repeat(5000);
  const convo = [
    { role: "user", text: "do it" },
    { role: "assistant", text: "", toolCalls: [{ id: "1", name: "write_file", args: { path: "a.js", content: big } }] },
    { role: "tool", results: [{ id: "1", name: "write_file", content: big }] },
    { role: "assistant", text: "", toolCalls: [{ id: "2", name: "read_file", args: { path: "a.js" } }] },
    { role: "tool", results: [{ id: "2", name: "read_file", content: big }] },
  ];
  fitConversation(convo, 6000);
  assert.ok(convo[1].toolCalls[0].args.content.length < 200);
  assert.ok(convo[2].results[0].content.length < 200);
  assert.equal(convo[4].results[0].content.length, 5000); // the newest result is kept whole
  assert.equal(convo[0].text, "do it");
});

test("agent: syntax check and file listing", () => {
  assert.equal(syntaxProblem("a.js", "const a = <div/>;"), null);
  assert.equal(syntaxProblem("a.ts", "const a: number = 1;"), null);
  assert.equal(syntaxProblem("a.py", "def ("), null);
  assert.match(syntaxProblem("a.json", "{oops"), /JSON|Expected/);
  assert.ok(syntaxProblem("a.mjs", "export const = 1"));
  assert.equal(formatTree({ entries: [], truncated: false }), "(the folder is empty)");
  assert.match(formatTree({ entries: [{ path: "src", dir: true }, { path: "src/a.js", dir: false }], truncated: false }), /^src\/\nsrc\/a\.js$/);
});

test("session: a task runs, asks before deleting, can be undone", async () => {
  const { dir, clean } = await project();
  const events = [];
  const saved = [];
  const model = scripted([[{ name: "write_file", args: { path: "new.txt", content: "hi" } }, { name: "delete_file", args: { path: "README.md" } }], "All done."]);
  let session;
  session = createCodingSession({
    emit: (e) => {
      events.push(e);
      if (e.type === "coding.ask") session.methods["coding.answer"]({ id: e.id, allow: true });
    },
    model: () => ({ baseUrl: "http://127.0.0.1:1" }),
    pickFolder: async () => dir,
    remember: async (f) => void saved.push(f),
    makeProvider: () => model,
  });
  await assert.rejects(session.methods["coding.send"]({ text: "go" }), /Choose a folder/);
  const opened = await session.methods["coding.choose"]();
  assert.equal(opened.folder.name, "project");
  assert.equal(saved.length, 1);
  await assert.rejects(session.methods["coding.send"]({ text: " " }), /Describe what you want/);

  const done = new Promise((resolve) => { const t = setInterval(() => { if (events.some((e) => e.type === "coding.done")) { clearInterval(t); resolve(); } }, 5); });
  const started = await session.methods["coding.send"]({ text: "make it" });
  assert.equal(started.running, true);
  await assert.rejects(session.methods["coding.send"]({ text: "again" }), /Wait for the current task/);
  await done;
  const after = await session.methods["coding.state"]();
  assert.equal(after.running, false);
  assert.deepEqual(after.messages.map((m) => m.role), ["user", "assistant"]);
  assert.deepEqual(after.changes, [{ path: "new.txt", kind: "created" }, { path: "README.md", kind: "deleted" }].sort((a, b) => a.path.localeCompare(b.path)));
  assert.equal((await session.methods["coding.file"]({ path: "new.txt" })).text, "hi");
  const undone = await session.methods["coding.undo"]();
  assert.deepEqual(undone.changes, []);
  assert.equal(await readFile(path.join(dir, "README.md"), "utf8"), "# Demo\n");
  await clean();
});

test("session: without a running model a task is refused", async () => {
  const { dir, clean } = await project();
  const session = createCodingSession({ emit: () => {}, model: () => null, pickFolder: async () => null });
  assert.equal((await session.methods["coding.choose"]()).folder, null);
  await session.open(dir);
  await assert.rejects(session.methods["coding.send"]({ text: "go" }), /not running/);
  await clean();
});

test("commands: run in the folder, report failure, stop on a time limit or when cancelled", async () => {
  const { runCommand } = await import("../src/core/coding/command.mjs");
  const { dir, clean } = await project({ "hello.js": "console.log('hi from', require('path').basename(process.cwd()));\n", "bad.js": "console.error('boom'); process.exit(3);\n", "wait.js": "setInterval(() => {}, 1000);\n" });
  assert.deepEqual(await runCommand({ command: "node hello.js", cwd: dir }), { code: 0, output: "hi from project", timedOut: false });
  const bad = await runCommand({ command: "node bad.js", cwd: dir });
  assert.deepEqual([bad.code, bad.output], [3, "boom"]);
  assert.notEqual((await runCommand({ command: "no-such-program-coid-xyz", cwd: dir })).code, 0);
  const slow = await runCommand({ command: "node wait.js", cwd: dir, timeoutMs: 700 });
  assert.equal(slow.timedOut, true);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 400);
  await assert.rejects(runCommand({ command: "node wait.js", cwd: dir, signal: controller.signal }));
  const long = await runCommand({ command: `node -e "for (let i = 0; i < 4000; i++) console.log('line ' + i)"`, cwd: dir });
  assert.match(long.output, /^\(earlier output left out\)/);
  assert.match(long.output, /line 3999$/);
  await clean();
});

test("agent: a command needs a yes, runs inside the project, and its result goes back to the model", async () => {
  const { dir, clean } = await project({ "sub/where.js": "console.log(require('path').basename(process.cwd()));\n", "fail.js": "process.exit(2);\n" });
  const ws = await openWorkspace(dir);
  const run = (args) => [{ name: "run_command", args }];
  const asked = [];
  const model = scripted([run({ command: "node where.js", folder: "sub" }), run({ command: "node fail.js" }), run({ command: "node x.js", folder: "../.." }), run({ command: "a\nb" }), "Done."]);
  const events = [];
  const out = await runCodingAgent({ provider: model, workspace: ws, history: [{ role: "user", text: "x" }], ask: async (q) => (asked.push(q), true), onEvent: (e) => events.push(e) });
  assert.equal(out.text, "Done.");
  assert.deepEqual(asked, [{ kind: "command", command: "node where.js", folder: "sub" }, { kind: "command", command: "node fail.js", folder: "" }]);
  const results = model.seen.at(-1).messages.filter((m) => m.role === "tool").flatMap((m) => m.results.map((r) => r.content));
  assert.match(results[0], /finished without errors\.\nsub$/);
  assert.match(results[1], /failed with exit code 2/);
  assert.match(results[2], /outside the project folder/);
  assert.match(results[3], /one short command/);
  assert.deepEqual(events.filter((e) => e.type === "tool" && e.name === "run_command" && e.ok).map((e) => e.code), [0, 2]);

  const refused = scripted([run({ command: "node where.js", folder: "sub" }), "Not run."]);
  await runCodingAgent({ provider: refused, workspace: ws, history: [{ role: "user", text: "x" }], ask: async () => false });
  assert.match(refused.seen.at(-1).messages.findLast((m) => m.role === "tool").results[0].content, /did not allow that command/);
  await clean();
});

test("undo: a file that is not text comes back byte for byte", async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80, 0x0a]);
  const { dir, clean } = await project({ "a.txt": "one\n" });
  await writeFile(path.join(dir, "logo.png"), bytes);
  const ws = await openWorkspace(dir);
  await ws.remove("logo.png");
  await ws.write("a.txt", "two\n");
  assert.deepEqual((await ws.changes()).map((c) => [c.path, c.kind]), [["a.txt", "changed"], ["logo.png", "deleted"]]);
  await ws.undo();
  assert.ok((await readFile(path.join(dir, "logo.png"))).equals(bytes));
  assert.equal(await readFile(path.join(dir, "a.txt"), "utf8"), "one\n");
  await clean();
});

test("agent: a path that is a folder is a tool problem the model can work around, not the end of the task", async () => {
  const { dir, clean } = await project();
  const ws = await openWorkspace(dir);
  const model = scripted([[{ name: "write_file", args: { path: "src", content: "x" } }], "Used another name."]);
  const out = await runCodingAgent({ provider: model, workspace: ws, history: [{ role: "user", text: "x" }] });
  assert.equal(out.text, "Used another name.");
  assert.match(model.seen.at(-1).messages.findLast((m) => m.role === "tool").results[0].content, /^Error: src is a folder, not a file/);
  await clean();
});

test("agent: a long result is cut to what a small model can hold", async () => {
  const { dir, clean } = await project({ "big.txt": Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n") });
  const ws = await openWorkspace(dir);
  const model = scripted([[{ name: "read_file", args: { path: "big.txt" } }], "Read."]);
  await runCodingAgent({ provider: model, workspace: ws, history: [{ role: "user", text: "x" }], budgetChars: 6000 });
  const result = model.seen.at(-1).messages.findLast((m) => m.role === "tool").results[0].content;
  assert.ok(result.length < 3500, String(result.length));
  assert.match(result, /cut short/);
  await clean();
});

test("model connection: the request carries the key, the tools and the conversation; broken arguments are flagged", async () => {
  const { createOpenAiProvider } = await import("../src/core/coding/provider/openai.mjs");
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      choices: [{ message: { content: null, tool_calls: [
        { id: "a", type: "function", function: { name: "read_file", arguments: '{"path":"app.js"}' } },
        { id: "b", type: "function", function: { name: "read_file", arguments: '{"path":' } },
      ] } }],
      usage: { prompt_tokens: 9, completion_tokens: 4 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const provider = createOpenAiProvider({ model: "local", baseUrl: "http://127.0.0.1:9/v1/", apiKey: "secret-key", fetchImpl, sleep: async () => {} });
  const reply = await provider.generate({
    system: "SYS",
    messages: [
      { role: "user", text: "hi" },
      { role: "assistant", text: "", toolCalls: [{ id: "x", name: "list_files", args: {} }] },
      { role: "tool", results: [{ id: "x", name: "list_files", content: "none", isError: false }] },
    ],
    tools: [{ name: "read_file", description: "d", parameters: { type: "object", properties: {} } }],
  });
  assert.deepEqual(reply.message.toolCalls[0], { id: "a", name: "read_file", args: { path: "app.js" } });
  assert.ok(reply.message.toolCalls[1].argsError);
  assert.deepEqual(reply.usage, { inputTokens: 9, outputTokens: 4 });
  assert.equal(calls[0].url, "http://127.0.0.1:9/v1/chat/completions");
  assert.equal(calls[0].headers.authorization, "Bearer secret-key");
  assert.deepEqual(calls[0].body.messages.map((m) => m.role), ["system", "user", "assistant", "tool"]);
  assert.equal(calls[0].body.tools[0].function.name, "read_file");
});
