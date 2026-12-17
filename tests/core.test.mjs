// Tests for the app core. Nothing here downloads a real model or starts a
// real runner: downloads come from a small server on this computer, and the
// runner and the model are stand-ins.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";

import { MODELS, recommendModel, describeFit, placement, modelUrl } from "../src/core/catalog.mjs";
import { parseNvidiaSmi } from "../src/core/hardware.mjs";
import { downloadFile, DownloadError } from "../src/core/download.mjs";
import { runnerAssets, RUNNER_TAG } from "../src/core/runner.mjs";
import { createChatStore, titleFrom } from "../src/core/chats.mjs";
import { sseData, streamChat, ModelError } from "../src/core/stream.mjs";
import { createCore, trimHistory, historyBudget } from "../src/core/core.mjs";

const tmp = () => mkdtemp(path.join(os.tmpdir(), "coid-test-"));
const laptop = { platform: "win32", arch: "x64", ramGb: 15.4, gpu: { name: "RTX 3050", vendor: "nvidia", vramGb: 4 }, freeDiskGb: 90 };
const mac = { platform: "darwin", arch: "arm64", ramGb: 32, gpu: { name: "Apple GPU", vramGb: 32, shared: true } };

// ---------- which model fits ----------

test("models: the suggestion follows the computer's memory", () => {
  assert.equal(recommendModel({ ramGb: 1.9 }), null);
  assert.equal(recommendModel({ ramGb: 3.4 }).id, "qwen3.5-2b");
  assert.equal(recommendModel({ ramGb: 3.9 }).id, "qwen3.5-2b");
  assert.equal(recommendModel({ ramGb: 7.7 }).id, "qwen3.5-4b");
  // A model that fits wholly on the graphics card beats a bigger one that
  // would have to run from main memory: a 4 GB card carries the 3 GB model.
  assert.equal(recommendModel(laptop).id, "qwen3.5-4b");
  assert.equal(recommendModel({ ramGb: 15.4, gpu: { vramGb: 8 } }).id, "qwen3.5-9b");
  assert.equal(recommendModel({ ramGb: 15.4, gpu: { vramGb: 12 } }).id, "gemma-4-12b");
  // With no graphics card, plenty of memory still does not make a big model quick.
  assert.equal(recommendModel({ ramGb: 31.8 }).id, "qwen3.5-4b");
  // An Apple chip shares fast memory between the system and graphics.
  assert.equal(recommendModel(mac).id, "gemma-4-12b");
  assert.equal(recommendModel({ ...mac, ramGb: 16 }).id, "qwen3.5-9b");
  assert.deepEqual(MODELS.map((m) => placement(m, laptop)), ["card", "card", "memory", "none"]);
  assert.equal(recommendModel({ ramGb: 2, gpu: { vramGb: 24 } }), null);
});

test("models: each one is marked as fitting, best, or too big", () => {
  assert.deepEqual(MODELS.map((m) => describeFit(m, laptop)), ["fits", "recommended", "slow", "too-big"]);
  assert.deepEqual(MODELS.map((m) => describeFit(m, { ramGb: 31.8 })), ["fits", "recommended", "slow", "slow"]);
  assert.deepEqual(MODELS.map((m) => describeFit(m, { ramGb: 3 })), ["too-big", "too-big", "too-big", "too-big"]);
  assert.deepEqual(MODELS.map((m) => describeFit(m, { ramGb: 3.8 })), ["recommended", "too-big", "too-big", "too-big"]);
});

test("models: every entry is complete and points at one file", () => {
  for (const model of MODELS) {
    assert.match(model.sha256, /^[a-f0-9]{64}$/);
    assert.match(modelUrl(model), /^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/main\/[\w.-]+\.gguf\?download=true$/);
    assert.ok(model.ramLabelGb > model.minRamGb);
  }
});

test("computer: reads the graphics card line, ignores junk", () => {
  assert.deepEqual(parseNvidiaSmi("NVIDIA GeForce RTX 3050 Laptop GPU, 4096\r\n"), { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vendor: "nvidia", vramGb: 4 });
  assert.equal(parseNvidiaSmi(""), null);
  assert.equal(parseNvidiaSmi("command not found"), null);
});

test("runner: picks a build for each kind of computer", () => {
  assert.match(runnerAssets({ platform: "win32", arch: "x64" })[0].name, /win-vulkan-x64\.zip$/);
  assert.match(runnerAssets({ platform: "win32", arch: "x64" })[1].name, /win-cpu-x64\.zip$/);
  assert.match(runnerAssets({ platform: "darwin", arch: "arm64" })[0].name, /macos-arm64\.tar\.gz$/);
  // An NVIDIA card gets NVIDIA's own build first, with its second file, then the others.
  const nvidia = runnerAssets(laptop);
  assert.match(nvidia[0].name, /win-cuda-13\.5-x64\.zip$/);
  assert.match(nvidia[0].extra[0].name, /^cudart-/);
  assert.match(nvidia[1].name, /win-vulkan-x64\.zip$/);
  assert.equal(nvidia.length, 3);
  assert.ok(runnerAssets({ platform: "linux", arch: "x64" })[0].url.includes(`/${RUNNER_TAG}/`));
  assert.deepEqual(runnerAssets({ platform: "sunos", arch: "x64" }), []);
});

// ---------- downloads ----------

function fileServer(body, { ignoreRange = false, cutAt = null } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.headers.range || null);
    const match = /bytes=(\d+)-/.exec(req.headers.range || "");
    const from = match && !ignoreRange ? Number(match[1]) : 0;
    if (from >= body.length) return res.writeHead(416).end();
    const slice = body.subarray(from);
    res.writeHead(from ? 206 : 200, { "content-length": slice.length });
    if (cutAt !== null && !from) {
      res.write(slice.subarray(0, cutAt));
      setTimeout(() => res.destroy(), 20);
    } else res.end(slice);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/file`, requests, close: () => new Promise((r) => server.close(r)) }))
  );
}
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");

test("download: saves the file, reports progress, checks it", async () => {
  const dir = await tmp();
  const body = Buffer.from("x".repeat(200_000));
  const server = await fileServer(body);
  const seen = [];
  const dest = path.join(dir, "deep", "model.gguf");
  await downloadFile({ url: server.url, dest, sha256: sha(body), onProgress: (p) => seen.push(p) });
  assert.equal((await stat(dest)).size, body.length);
  assert.deepEqual(seen.at(-1), { received: body.length, total: body.length });
  await assert.rejects(stat(`${dest}.part`));
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

test("download: a broken connection is picked up where it stopped", async () => {
  const dir = await tmp();
  const body = Buffer.from(Array.from({ length: 100_000 }, (_, i) => i % 251));
  const dest = path.join(dir, "model.gguf");
  const flaky = await fileServer(body, { cutAt: 30_000 });
  await assert.rejects(downloadFile({ url: flaky.url, dest, sha256: sha(body), retries: 0 }));
  const saved = (await stat(`${dest}.part`)).size;
  assert.ok(saved > 0 && saved < body.length);
  await flaky.close();

  const good = await fileServer(body);
  await downloadFile({ url: good.url, dest, sha256: sha(body) });
  assert.equal(good.requests[0], `bytes=${saved}-`);
  assert.deepEqual(await readFile(dest), body);
  await good.close();
  await rm(dir, { recursive: true, force: true });
});

test("download: a dropped connection is continued without asking", async () => {
  const dir = await tmp();
  const body = Buffer.from(Array.from({ length: 100_000 }, (_, i) => i % 249));
  const dest = path.join(dir, "model.gguf");
  const flaky = await fileServer(body, { cutAt: 30_000 });
  await downloadFile({ url: flaky.url, dest, sha256: sha(body) });
  assert.equal(flaky.requests.length, 2);
  assert.match(flaky.requests[1], /^bytes=\d+-$/);
  assert.deepEqual(await readFile(dest), body);
  await flaky.close();
  await rm(dir, { recursive: true, force: true });
});

test("download: a server that cannot continue sends the whole file again", async () => {
  const dir = await tmp();
  const body = Buffer.from("abcdefghij".repeat(1000));
  const dest = path.join(dir, "model.gguf");
  await writeFile(`${dest}.part`, "abc");
  const server = await fileServer(body, { ignoreRange: true });
  await downloadFile({ url: server.url, dest, sha256: sha(body) });
  assert.deepEqual(await readFile(dest), body);
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

test("download: a damaged file is refused and thrown away", async () => {
  const dir = await tmp();
  const server = await fileServer(Buffer.from("not the real file"));
  const dest = path.join(dir, "model.gguf");
  await assert.rejects(downloadFile({ url: server.url, dest, sha256: "0".repeat(64) }), DownloadError);
  await assert.rejects(stat(dest));
  await assert.rejects(stat(`${dest}.part`));
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

// ---------- chats ----------

test("chats: create, update, list newest first, delete", async () => {
  const dir = await tmp();
  const store = createChatStore({ dir });
  assert.deepEqual(await store.list(), []);
  const a = await store.create();
  const b = await store.create();
  await store.update(a.id, (old) => ({ title: "First", messages: [...old.messages, { role: "user", content: "hi" }] }));
  const list = await store.list();
  assert.deepEqual(list.map((c) => c.id), [a.id, b.id]);
  assert.equal((await store.get(a.id)).messages.length, 1);
  await store.remove(a.id);
  assert.equal(await store.get(a.id), null);
  await assert.rejects(store.get("../../secrets"), /does not exist/);
  await writeFile(path.join(dir, "broken.json"), "{oops");
  assert.equal((await store.list()).length, 1);
  await rm(dir, { recursive: true, force: true });
});

test("chats: a title is made from the first message", () => {
  assert.equal(titleFrom("  Hello\n there  "), "Hello there");
  assert.equal(titleFrom(""), "New chat");
  assert.ok(titleFrom("x".repeat(200)).length <= 48);
});

test("chats: only the newest part of a long chat is sent to the model", () => {
  const messages = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "m".repeat(1000) + i }));
  const kept = trimHistory(messages, 5000);
  assert.ok(kept.length < 8);
  assert.equal(kept[0].role, "user");
  assert.equal(kept.at(-1), messages.at(-1));
  assert.equal(trimHistory([{ role: "user", content: "x".repeat(99_999) }], 10).length, 1);
  // A small model is sent less, so the question and the answer both fit.
  assert.equal(historyBudget(4096), 6144);
  assert.equal(historyBudget(16384), 24_000);
});

// ---------- talking to a model ----------

const encoder = new TextEncoder();
const sseResponse = (chunks, status = 200) =>
  new Response(new ReadableStream({ start(c) { chunks.forEach((chunk) => c.enqueue(encoder.encode(chunk))); c.close(); } }), { status });

test("stream: reads answer text and thinking, even when a line is split", async () => {
  const fetchImpl = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\ndata: {"choices":[{"delta":{"con',
      'tent":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":7}}\n\ndata: [DONE]\n\n',
    ]);
  const pieces = [];
  for await (const piece of streamChat({ baseUrl: "http://x/", messages: [], fetchImpl })) pieces.push(piece);
  assert.deepEqual(pieces, [{ thinking: "hmm" }, { text: "Hel" }, { text: "lo" }, { done: true, usage: { total_tokens: 7 }, toolCalls: [] }]);
});

test("stream: errors become plain messages", async () => {
  const refused = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects((async () => { for await (const _ of streamChat({ baseUrl: "http://x", messages: [], fetchImpl: refused })); })(), /could not be reached/);
  const bad = async () => new Response('{"error":{"message":"context too long"}}', { status: 400 });
  await assert.rejects((async () => { for await (const _ of streamChat({ baseUrl: "http://x", messages: [], fetchImpl: bad })); })(), (e) => e instanceof ModelError && /too long for the model/.test(e.message));
});

test("stream: splits lines correctly", async () => {
  const body = (async function* () { yield encoder.encode("data: a\r\n: comment\ndata: b"); })();
  const out = [];
  for await (const line of sseData(body)) out.push(line);
  assert.deepEqual(out, ["a", "b"]);
});

// ---------- the core as a whole ----------

async function coreWithFakeModel({ reply = ["Hi ", "there"], fail = false } = {}) {
  const dataDir = await tmp();
  const model = MODELS[1];
  await mkdir(path.join(dataDir, "models"), { recursive: true });
  await writeFile(path.join(dataDir, "models", model.file), "stand-in");
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    if (fail) return new Response('{"error":{"message":"out of memory"}}', { status: 500 });
    return sseResponse([...reply.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`), "data: [DONE]\n\n"]);
  };
  const started = [];
  const makeRunner = ({ onStatus }) => {
    let current = null;
    return {
      async start({ modelPath, onCard }) { started.push({ modelPath, onCard }); onStatus({ state: "loading" }); current = { modelPath, baseUrl: "http://127.0.0.1:1" }; onStatus({ state: "ready" }); return current; },
      async stop() { current = null; },
      get current() { return current; },
    };
  };
  const core = await createCore({ dataDir, fetchImpl, hardware: laptop, makeRunner });
  const events = [];
  core.on((event) => events.push(event));
  const until = (type) => new Promise((resolve) => { const off = core.on((e) => { if (e.type === type) { off(); resolve(e); } }); });
  return { core, events, sent, until, model, dataDir, started };
}

test("core: a message is answered, streamed and saved", async () => {
  const { core, events, sent, until, model, dataDir, started } = await coreWithFakeModel();
  const info = await core.call("system.info");
  assert.equal(info.recommended, "qwen3.5-4b");
  assert.equal((await core.call("models.list"))[1].status, "installed");
  await assert.rejects(core.call("engine.start", { modelId: MODELS[2].id }), /Download this model first/);

  const chat = await core.call("chats.create");
  await assert.rejects(core.call("chat.send", { chatId: chat.id, text: "hello" }), /not running/);
  await core.call("engine.start", { modelId: model.id });
  assert.equal((await core.call("engine.status")).state, "ready");
  // The 3 GB model fits the 4 GB card, so it is loaded onto it whole.
  assert.equal(started[0].onCard, true);
  assert.equal((await core.call("settings.get")).activeModel, model.id);

  const done = until("chat.done");
  await core.call("chat.send", { chatId: chat.id, text: "  What is 2 + 2?  " });
  await done;
  const saved = await core.call("chats.get", { id: chat.id });
  assert.equal(saved.title, "What is 2 + 2?");
  assert.deepEqual(saved.messages.map((m) => [m.role, m.content]), [["user", "What is 2 + 2?"], ["assistant", "Hi there"]]);
  assert.deepEqual(events.filter((e) => e.type === "chat.delta").map((e) => e.text), ["Hi ", "there"]);
  assert.equal(sent[0].messages[0].role, "system");
  assert.equal(sent[0].stream, true);
  await assert.rejects(core.call("chat.send", { chatId: chat.id, text: "   " }), /Write a message/);
  await assert.rejects(core.call("nope"), /Unknown request/);
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("core: a model failure is reported and the question is kept", async () => {
  const { core, until, model, dataDir } = await coreWithFakeModel({ fail: true });
  await core.call("engine.start", { modelId: model.id });
  const chat = await core.call("chats.create");
  const failed = until("chat.error");
  await core.call("chat.send", { chatId: chat.id, text: "hello" });
  assert.match((await failed).message, /could not answer/);
  assert.equal((await core.call("chats.get", { id: chat.id })).messages.length, 1);
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("core: removing the model in use stops it", async () => {
  const { core, model, dataDir } = await coreWithFakeModel();
  await core.call("engine.start", { modelId: model.id });
  await core.call("models.remove", { id: model.id });
  assert.equal((await core.call("engine.status")).state, "stopped");
  assert.equal((await core.call("models.list"))[1].status, "missing");
  assert.equal((await core.call("settings.get")).activeModel, null);
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("core: a stopped answer keeps what was written, and a returning screen can see an answer is under way", async () => {
  const dataDir = await tmp();
  const model = MODELS[1];
  await mkdir(path.join(dataDir, "models"), { recursive: true });
  await writeFile(path.join(dataDir, "models", model.file), "stand-in");
  const fetchImpl = async (url, init) =>
    new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Half an" } }] })}\n\n`));
        init.signal.addEventListener("abort", () => controller.error(init.signal.reason));
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const makeRunner = ({ onStatus }) => { let current = null; return { async start({ modelPath }) { current = { modelPath, baseUrl: "http://127.0.0.1:1", apiKey: "k" }; onStatus({ state: "ready" }); return current; }, async stop() { current = null; }, get current() { return current; } }; };
  const core = await createCore({ dataDir, fetchImpl, hardware: laptop, makeRunner });
  await core.call("engine.start", { modelId: model.id });
  const chat = await core.call("chats.create");
  const first = new Promise((resolve) => core.on((e) => e.type === "chat.delta" && resolve()));
  const done = new Promise((resolve) => core.on((e) => e.type === "chat.done" && resolve(e)));
  await core.call("chat.send", { chatId: chat.id, text: "hello" });
  await first;
  assert.deepEqual(await core.call("chat.state", { chatId: chat.id }), { running: true, question: null });
  await assert.rejects(core.call("chat.send", { chatId: chat.id, text: "again" }), /Wait for the current answer/);
  await core.call("chat.stop", { chatId: chat.id });
  assert.equal((await done).stopped, true);
  const saved = (await core.call("chats.get", { id: chat.id })).messages.at(-1);
  assert.deepEqual([saved.content, saved.stopped], ["Half an", true]);
  assert.equal((await core.call("chat.state", { chatId: chat.id })).running, false);
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("core: choosing another model while one is loading ends the first load and keeps the second", async () => {
  const dataDir = await tmp();
  await mkdir(path.join(dataDir, "models"), { recursive: true });
  for (const model of MODELS.slice(0, 2)) await writeFile(path.join(dataDir, "models", model.file), "stand-in");
  const log = [];
  const makeRunner = ({ onStatus }) => {
    let current = null;
    let turn = 0;
    return {
      async start({ modelPath }) {
        const mine = ++turn;
        log.push(`start ${path.basename(modelPath)}`);
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (mine !== turn) throw new Error("stopped");
        current = { modelPath, baseUrl: "http://127.0.0.1:1" };
        onStatus({ state: "ready" });
        return current;
      },
      async stop() { turn++; current = null; log.push("stop"); },
      get current() { return current; },
    };
  };
  const core = await createCore({ dataDir, hardware: laptop, makeRunner });
  const first = assert.rejects(core.call("engine.start", { modelId: MODELS[0].id }));
  const second = core.call("engine.start", { modelId: MODELS[1].id });
  await first;
  await second;
  const status = await core.call("engine.status");
  assert.deepEqual([status.state, status.modelId], ["ready", MODELS[1].id]);
  // The first choice is given up before or during its load; only the second model ends up loaded.
  assert.equal(log.at(-1), `start ${MODELS[1].file}`);
  assert.ok(log.includes("stop"));
  assert.equal((await core.call("settings.get")).activeModel, MODELS[1].id);
  // Removing a model that is still loading ends its load too.
  const loading = new Promise((resolve) => core.on((e) => e.type === "engine.status" && e.state === "preparing" && resolve()));
  const third = assert.rejects(core.call("engine.start", { modelId: MODELS[0].id }));
  await loading;
  await core.call("models.remove", { id: MODELS[0].id });
  await third;
  assert.equal((await core.call("engine.status")).state, "stopped");
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("runner: every build of the release has a checksum", () => {
  for (const computer of [laptop, mac, { platform: "win32", arch: "arm64" }, { platform: "darwin", arch: "x64" }, { platform: "linux", arch: "x64" }, { platform: "linux", arch: "arm64" }]) {
    for (const asset of runnerAssets(computer).flatMap((a) => [a, ...(a.extra || [])])) assert.match(asset.sha256 || "", /^[0-9a-f]{64}$/, asset.name);
  }
});
