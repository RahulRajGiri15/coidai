// Tests for the app core. Nothing here downloads a real model or starts a
// real runner: downloads come from a small server on this computer, and the
// runner and the model are stand-ins.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";

import { MODELS, recommendModel, describeFit, placement, modelUrl } from "../src/core/catalog.mjs";
import { askNvidia, cudaFamily, parseNvidiaSmi } from "../src/core/hardware.mjs";
import { diskError, downloadFile, DownloadError } from "../src/core/download.mjs";
import { cardNote, createRunner, parseDevices, runnerAssets, RUNNER_TAG } from "../src/core/runner.mjs";
import { createChatStore, titleFrom } from "../src/core/chats.mjs";
import { sseData, streamChat, ModelError } from "../src/core/stream.mjs";
import { createCore, trimHistory, historyBudget } from "../src/core/core.mjs";

const tmp = () => mkdtemp(path.join(os.tmpdir(), "coid-test-"));
const laptop = { platform: "win32", arch: "x64", ramGb: 15.4, gpu: { name: "RTX 3050", vendor: "nvidia", vramGb: 4, driver: "620.67", cuda: 13 }, freeDiskGb: 90 };
const withDriver = (driver, cuda) => ({ ...laptop, gpu: { ...laptop.gpu, driver, cuda } });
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

test("models: a graphics card that cannot be used is not counted on", () => {
  const card = { ramGb: 15.4, gpu: { vendor: "nvidia", vramGb: 12 } };
  assert.equal(recommendModel(card).id, "gemma-4-12b");
  const unused = { ...card, gpu: { ...card.gpu, usable: false } };
  assert.equal(recommendModel(unused).id, "qwen3.5-4b");
  assert.deepEqual(MODELS.map((m) => placement(m, unused)), ["memory", "memory", "memory", "none"]);
  assert.deepEqual(MODELS.map((m) => describeFit(m, unused)), ["fits", "recommended", "slow", "too-big"]);
  assert.equal(recommendModel({ ...card, gpu: { ...card.gpu, usable: true } }).id, "gemma-4-12b");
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
  assert.deepEqual(parseNvidiaSmi("NVIDIA GeForce RTX 3050 Laptop GPU, 4096, 566.07, 8.6\r\n"), { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vendor: "nvidia", vramGb: 4, driver: "566.07", cuda: 12 });
  // A driver that does not say what the card can do, or says nothing about itself.
  assert.deepEqual(parseNvidiaSmi("GeForce GTX 1060, 6144, 472.12"), { name: "GeForce GTX 1060", vendor: "nvidia", vramGb: 6, driver: "472.12", cuda: 0 });
  assert.deepEqual(parseNvidiaSmi("GeForce GTX 1060, 6144"), { name: "GeForce GTX 1060", vendor: "nvidia", vramGb: 6, driver: null, cuda: null });
  assert.equal(parseNvidiaSmi(""), null);
  assert.equal(parseNvidiaSmi("command not found"), null);
});

test("computer: which NVIDIA programs a driver and card can run", () => {
  const cases = [["621.40", "8.6", 13], ["580.88", "7.5", 13], ["580.88", undefined, 12], ["580.88", "[N/A]", 12], ["579.99", "8.6", 12], ["566.07", "8.6", 12], ["528.33", "8.6", 12], ["527.41", "8.6", 0], ["472.12", "7.5", 0], ["", "8.6", null], ["[N/A]", "8.6", null]];
  for (const [driver, compute, family] of cases) assert.equal(cudaFamily(driver, compute), family, `${driver} ${compute}`);
  // The newer family no longer holds code for cards before the Turing generation, whatever their driver.
  assert.equal(cudaFamily("580.88", "6.1"), 12);
});

test("computer: an older NVIDIA driver that refuses the full question is asked a shorter one", async () => {
  const asked = [];
  const old = await askNvidia(async (program, [fields]) => {
    asked.push(fields.includes("compute_cap"));
    return asked.at(-1) ? { text: null, refused: true } : { text: "GTX 1060, 6144, 391.35\n", refused: false };
  });
  assert.deepEqual([asked, old.name, old.cuda], [[true, false], "GTX 1060", 0]);
  // Without NVIDIA's program there is no second try.
  asked.length = 0;
  assert.equal(await askNvidia(async () => (asked.push(1), { text: null, refused: false })), null);
  assert.equal(asked.length, 1);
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
  // A driver from before the newer family gets the older one, with its own second file.
  const older = runnerAssets(withDriver("566.07", 12));
  assert.deepEqual(older.map((a) => a.name), [`llama-${RUNNER_TAG}-bin-win-cuda-12.4-x64.zip`, `llama-${RUNNER_TAG}-bin-win-vulkan-x64.zip`, `llama-${RUNNER_TAG}-bin-win-cpu-x64.zip`]);
  assert.deepEqual(older[0].extra.map((a) => a.name), ["cudart-llama-bin-win-cuda-12.4-x64.zip"]);
  assert.match(runnerAssets(withDriver(null, null))[0].name, /win-cuda-12\.4-x64\.zip$/);
  // Too old for both: no large download that could never reach the card.
  assert.match(runnerAssets(withDriver("472.12", 0))[0].name, /win-vulkan-x64\.zip$/);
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

test("runner: reads the program's list of graphics devices", () => {
  assert.deepEqual(parseDevices("Available devices:\r\n  CUDA0: NVIDIA GeForce RTX 3050 Laptop GPU (4095 MiB, 3355 MiB free)\r\n"), ["NVIDIA GeForce RTX 3050 Laptop GPU"]);
  assert.deepEqual(parseDevices("Available devices:\n  Vulkan0: AMD Radeon(TM) Graphics (8105 MiB, 7300 MiB free)\n  Vulkan1: Other card\n"), ["AMD Radeon(TM) Graphics", "Other card"]);
  assert.deepEqual(parseDevices("0.00.102 E ggml_cuda_init: failed to initialize CUDA: (null)\nAvailable devices:\n  (none)\n"), []);
});

// A runner whose downloads, unpacking and program are stand-ins: `sees` says
// which graphics devices a build finds, `exits` which starts end at once, and
// `cuts` which downloads break off after a few bytes.
const PROGRAM = process.platform === "win32" ? "llama-server.exe" : "llama-server";
async function fakeRunner(hardware, { dir, sees = () => ["NVIDIA GeForce RTX 3050"], exits = () => false, unpack = () => {}, cuts = () => false, free = 100e9 } = {}) {
  dir ||= await tmp();
  const body = Buffer.from("a build");
  const world = { dir, online: true, asked: [], launched: [], status: [] };
  let running = false;
  const assetsFor = (computer) => runnerAssets(computer).map((a) => ({ ...a, sha256: sha(body), extra: a.extra?.map((e) => ({ ...e, sha256: sha(body) })) }));
  world.runner = createRunner({
    dir,
    hardware,
    assetsFor,
    onStatus: (status) => world.status.push(status),
    fetchImpl: async (url, init) => {
      if (url.endsWith("/health")) return new Response("", { status: running ? 200 : 503 });
      init?.signal?.throwIfAborted();
      const name = url.split("/").pop();
      world.asked.push(name);
      if (!world.online) throw new TypeError("fetch failed");
      const from = Number(/bytes=(\d+)-/.exec(init?.headers?.range || "")?.[1] || 0);
      const rest = body.subarray(from);
      const pieces = cuts(name) ? [rest.subarray(0, 3)] : [rest];
      const stream = new ReadableStream({ pull: (out) => (pieces.length ? out.enqueue(pieces.shift()) : cuts(name) ? out.error(new TypeError("terminated")) : out.close()) });
      return new Response(stream, { status: from ? 206 : 200, headers: { "content-length": String(rest.length) } });
    },
    unpack: async (archive, dest) => {
      await unpack(path.basename(archive), dest);
      await writeFile(path.join(dest, PROGRAM), path.basename(archive));
    },
    devicesOf: async (server, signal) => sees(path.basename(path.dirname(server)), signal),
    freeSpace: async () => free,
    spawnImpl: (server, args) => {
      const build = path.basename(path.dirname(server));
      world.launched.push({ build, whole: args.includes("-ngl") });
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      proc.kill = () => setImmediate(() => proc.emit("close", 0));
      running = !exits(build, args);
      if (!running) proc.kill();
      return proc;
    },
  });
  // Starts a model and returns the last word on it: the "ready" status.
  world.start = async (modelPath = "model.gguf") => {
    await world.runner.start({ modelPath, contextTokens: 4096, onCard: true });
    return world.status.at(-1);
  };
  world.inside = async () => (await readdir(dir)).sort();
  world.note = async () => JSON.parse(await readFile(path.join(dir, "variant.json"), "utf8"));
  world.done = async () => { await world.runner.stop(); await rm(dir, { recursive: true, force: true }); };
  return world;
}
const CUDA13 = `llama-${RUNNER_TAG}-bin-win-cuda-13.5-x64`;
const CUDA12 = `llama-${RUNNER_TAG}-bin-win-cuda-12.4-x64`;
const VULKAN = `llama-${RUNNER_TAG}-bin-win-vulkan-x64`;
const RTX = "NVIDIA GeForce RTX 3050";
const EXTRA12 = "cudart-llama-bin-win-cuda-12.4-x64";

/** A folder as version 0.1.0 leaves it: one build, in a folder named after the release. */
async function installedByFirstVersion() {
  const dir = await tmp();
  await mkdir(path.join(dir, RUNNER_TAG), { recursive: true });
  await writeFile(path.join(dir, RUNNER_TAG, PROGRAM), "");
  await writeFile(path.join(dir, "variant.json"), JSON.stringify({ name: `${CUDA13}.zip`, tag: RUNNER_TAG, failed: [] }));
  return dir;
}

test("runner: a card in reach gets the whole model", async () => {
  const world = await fakeRunner(withDriver("566.07", 12));
  assert.deepEqual(await world.start(), { state: "ready", card: true, note: null });
  assert.deepEqual(world.asked, [`${CUDA12}.zip`, "cudart-llama-bin-win-cuda-12.4-x64.zip"]);
  assert.deepEqual(world.launched, [{ build: CUDA12, whole: true }]);
  await world.done();
});

test("runner: a build that starts but finds no card runs on the processor and says so", async () => {
  // The general build on a laptop with two graphics chips lists only the built-in one.
  for (const devices of [[], ["AMD Radeon(TM) Graphics"]]) {
    const world = await fakeRunner(laptop, { sees: () => devices });
    const ready = await world.start();
    assert.equal(ready.card, false);
    assert.match(ready.note, /cannot reach the RTX 3050.*processor.*NVIDIA driver/);
    assert.equal(world.launched[0].whole, false);
    await world.done();
  }
  const old = await fakeRunner(withDriver("472.12", 0), { sees: () => [] });
  assert.match((await old.start()).note, /driver on this computer \(472\.12\) is too old.*If NVIDIA has a newer driver/);
  await old.done();
  // A program that does not answer the question is left to its own devices.
  const silent = await fakeRunner(laptop, { sees: () => null });
  assert.deepEqual(await silent.start(), { state: "ready", card: null, note: null });
  assert.equal(silent.launched[0].whole, true);
  await silent.done();
  // Windows limits say nothing about other systems.
  const linux = { platform: "linux", arch: "x64", gpu: { ...laptop.gpu, driver: "525.60", cuda: 0 } };
  assert.match(cardNote(linux), /cannot reach/);
});

test("runner: when the driver changes, the installed build is replaced only if it no longer reaches the card", async () => {
  const dir = await installedByFirstVersion();
  const sees = (build) => (build === CUDA12 ? [RTX] : []);

  // With no connection the installed build keeps working, slowly, and nothing is thrown away.
  let world = await fakeRunner(withDriver("566.07", 12), { dir, sees });
  world.online = false;
  assert.match((await world.start()).note, /could not set up the part that uses the RTX 3050.*Check the internet connection.*tries again/);
  assert.deepEqual(world.launched, [{ build: RUNNER_TAG, whole: false }]);
  assert.deepEqual(await world.inside(), [RUNNER_TAG, "variant.json"]);
  // Another model does not wait for the same missing connection again.
  const tried = world.asked.length;
  assert.match((await world.start("other.gguf")).note, /Check the internet connection/);
  assert.equal(world.asked.length, tried);
  await world.runner.stop();

  // The next time the app opens there is a connection. What was left of older downloads goes too.
  await writeFile(path.join(dir, "old.zip.part"), "half");
  world = await fakeRunner(withDriver("566.07", 12), { dir, sees });
  assert.equal((await world.start()).card, true);
  assert.deepEqual(world.launched, [{ build: CUDA12, whole: true }]);
  assert.deepEqual(await world.inside(), [CUDA12, "variant.json"]);
  await world.runner.stop();

  // A newer driver still runs the older build, and a card that is switched off
  // for a while comes back: neither is a reason to download anything.
  for (const [computer, card] of [[laptop, true], [{ ...laptop, gpu: null }, null], [withDriver("566.07", 12), true]]) {
    world = await fakeRunner(computer, { dir, sees });
    assert.equal((await world.start()).card, card);
    assert.deepEqual([world.launched[0].build, world.asked], [CUDA12, []]);
    await world.runner.stop();
  }
  await world.done();
});

test("runner: a new build that cannot be put in place leaves the working one alone and frees the space", async () => {
  // No room for both: nothing is downloaded at all.
  let dir = await installedByFirstVersion();
  let world = await fakeRunner(withDriver("566.07", 12), { dir, sees: () => [], free: 1e9 });
  assert.match((await world.start()).note, /There is not enough free space on this disk/);
  assert.deepEqual([world.asked, world.launched[0].build], [[], RUNNER_TAG]);
  await world.done();

  dir = await installedByFirstVersion();
  world = await fakeRunner(withDriver("566.07", 12), { dir, sees: () => [], unpack: () => { throw new Error("tar: write error"); } });
  const { note } = await world.start();
  assert.match(note, /could not be unpacked/);
  assert.doesNotMatch(note, /internet/);
  assert.equal(world.launched[0].build, RUNNER_TAG);
  assert.deepEqual(await world.inside(), [RUNNER_TAG, "variant.json"]);
  await world.done();
});

test("runner: a build cut off half way is not taken for a finished one", async () => {
  const dir = await tmp();
  await writeFile(path.join(dir, "variant.json"), JSON.stringify({ tag: RUNNER_TAG, builds: [{ name: `${CUDA12}.zip`, folder: CUDA12 }], driver: "566.07", failed: [] }));
  const vouched = [];
  const world = await fakeRunner(withDriver("566.07", 12), { dir, unpack: async () => vouched.push((await world.note()).builds.length) });
  await world.start();
  assert.deepEqual(vouched, [0, 0]);
  assert.deepEqual((await world.note()).builds, [{ name: `${CUDA12}.zip`, folder: CUDA12 }]);
  await world.done();
});

test("runner: a note that points outside the app's folder is not followed", async () => {
  const elsewhere = await tmp();
  await writeFile(path.join(elsewhere, PROGRAM), "");
  for (const note of [(out) => ({ name: out, folder: out }), (out) => ({ builds: [null, { name: out, folder: out }, { name: `${CUDA13}.zip`, folder: out }] })]) {
    const dir = await tmp();
    await writeFile(path.join(dir, "variant.json"), JSON.stringify({ tag: RUNNER_TAG, failed: [], ...note(path.relative(dir, elsewhere)) }));
    const world = await fakeRunner(laptop, { dir, unpack: () => { throw new Error("tar: write error"); } });
    await assert.rejects(world.start(), /tar: write error/);
    assert.deepEqual(world.launched, []);
    await world.done();
  }
  await rm(elsewhere, { recursive: true, force: true });
});

test("runner: a build that cannot start is left out until the driver changes", async () => {
  const dir = await tmp();
  let world = await fakeRunner(withDriver("580.88", 13), { dir, exits: (build) => build === CUDA13, sees: (build) => (build === VULKAN ? ["AMD Radeon(TM) Graphics"] : [RTX]) });
  assert.match((await world.start()).note, /cannot reach the RTX 3050/);
  assert.equal(world.launched.at(-1).build, VULKAN);
  assert.deepEqual((await world.note()).failed, [`${CUDA13}.zip`]);
  await world.runner.stop();

  world = await fakeRunner(withDriver("580.88", 13), { dir, sees: () => [] });
  await world.start();
  assert.deepEqual([world.launched, world.asked], [[{ build: VULKAN, whole: false }], []]);
  await world.runner.stop();

  world = await fakeRunner(laptop, { dir });
  assert.equal((await world.start()).card, true);
  assert.deepEqual(world.launched, [{ build: CUDA13, whole: true }]);
  await world.done();
});

test("runner: a card that is busy with something else shares the model instead of losing its build", async () => {
  const world = await fakeRunner(laptop, { exits: (build, args) => args.includes("-ngl") });
  assert.deepEqual(await world.start(), { state: "ready", card: true, note: null });
  assert.deepEqual(world.launched, [{ build: CUDA13, whole: true }, { build: CUDA13, whole: false }]);
  assert.deepEqual((await world.note()).failed, []);
  await world.done();
});

test("runner: when a new build does not start, the finished one that worked is used again", async () => {
  // The driver was too old for NVIDIA's build; now it is new, but that build ends at once and the connection is gone.
  let world = await fakeRunner(withDriver("472.12", 0), { sees: () => [] });
  await world.start();
  assert.equal(world.launched[0].build, VULKAN);
  await world.runner.stop();
  const { dir } = world;
  world = await fakeRunner(laptop, { dir, sees: () => [], exits: (build) => build === CUDA13 && !(world.online = false) });
  assert.match((await world.start()).note, /cannot reach the RTX 3050/);
  assert.deepEqual(world.launched.map(({ build }) => build), [CUDA13, VULKAN]);
  assert.equal(world.asked.length, 2);
  assert.deepEqual(await world.inside(), [VULKAN, "variant.json"]);
  const { builds, failed } = await world.note();
  assert.deepEqual([builds, failed], [[{ name: `${VULKAN}.zip`, folder: VULKAN }], [`${CUDA13}.zip`]]);
  await world.done();

  // The build of version 0.1.0 is not the best one for this driver, but it runs when no other can be had.
  world = await fakeRunner(withDriver("566.07", 12), { dir: await installedByFirstVersion(), sees: () => [], exits: (build) => build === CUDA12 && !(world.online = false) });
  assert.match((await world.start()).note, /Check the internet connection/);
  assert.deepEqual(world.launched.map(({ build }) => build), [CUDA12, RUNNER_TAG]);
  await world.done();
});

test("runner: a model that no build can load does not make the app fetch them all again", async () => {
  let world = await fakeRunner(laptop, { exits: () => true });
  await assert.rejects(world.start(), /could not load on this computer/);
  assert.equal(world.asked.length, 4);
  assert.deepEqual((await world.note()).failed, []);
  world = await fakeRunner(laptop, { dir: world.dir });
  await world.start();
  assert.deepEqual([world.asked, world.launched], [[], [{ build: CUDA13, whole: true }]]);
  assert.deepEqual(await world.inside(), [CUDA13, "variant.json"]);
  await world.done();
});

test("runner: when no other build can be had, the reason the model did not load is what the user reads", async () => {
  const dir = await tmp();
  await writeFile(path.join(dir, "variant.json"), JSON.stringify({ tag: RUNNER_TAG, builds: [], driver: laptop.gpu.driver, failed: [`${CUDA13}.zip`] }));
  let world = await fakeRunner(laptop, { dir, sees: () => [], exits: () => true });
  await assert.rejects(world.start(), /could not load on this computer.*choose a smaller model/);
  assert.deepEqual(world.launched.map(({ build }) => build), [VULKAN, VULKAN.replace("vulkan", "cpu")]);
  await world.done();
  // A full disk is something the user can act on, so that is said instead.
  world = await fakeRunner(laptop, { exits: () => true, unpack: (archive) => { if (archive === `${VULKAN}.zip`) throw diskError(true); } });
  await assert.rejects(world.start(), /not enough free space/);
  await world.done();
});

test("runner: a model stopped at the last moment is not reported as started", async () => {
  const world = await fakeRunner(laptop);
  world.status.push = (status) => { if (status.state === "ready") world.runner.stop(); };
  await assert.rejects(world.start(), /was stopped/);
  assert.equal(world.runner.current, null);
  await world.done();
});

test("runner: a connection lost during the second file continues there, and what is saved counts as space", async () => {
  const dir = await installedByFirstVersion();
  let world = await fakeRunner(withDriver("566.07", 12), { dir, sees: () => [], cuts: (name) => name === `${EXTRA12}.zip` });
  assert.match((await world.start()).note, /Check the internet connection/);
  // A computer that already has a working build tries once more, not four times.
  assert.deepEqual(world.asked, [`${CUDA12}.zip`, `${EXTRA12}.zip`, `${EXTRA12}.zip`]);
  assert.deepEqual(await world.inside(), [RUNNER_TAG, `${EXTRA12}.zip.part`, `${CUDA12}.zip`, "variant.json"].sort());
  const kept = (await stat(path.join(dir, `${CUDA12}.zip`))).size + (await stat(path.join(dir, `${EXTRA12}.zip.part`))).size;
  await world.runner.stop();

  world = await fakeRunner(withDriver("566.07", 12), { dir, free: 2.5e9 - kept });
  assert.equal((await world.start()).card, true);
  assert.deepEqual(world.asked, [`${EXTRA12}.zip`]);
  assert.deepEqual(await world.inside(), [CUDA12, "variant.json"]);
  await world.runner.stop();

  // A saved file that is not what it should be is fetched again, never unpacked.
  await rm(path.join(dir, CUDA12), { recursive: true });
  await writeFile(path.join(dir, `${CUDA12}.zip`), "another");
  world = await fakeRunner(withDriver("566.07", 12), { dir });
  await world.start();
  assert.deepEqual(world.asked, [`${CUDA12}.zip`, `${EXTRA12}.zip`]);
  await world.done();
});

test("runner: choosing another model while a build is being unpacked waits for it and fetches nothing twice", async () => {
  // NVIDIA's builds come in two files: the first start stops after the one it is at, the second unpacks both.
  for (const [computer, files, unpacked] of [[{ ...laptop, gpu: null }, 1, 1], [laptop, 2, 3]]) {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let unpacking;
    const began = new Promise((resolve) => (unpacking = resolve));
    let count = 0;
    const world = await fakeRunner(computer, { unpack: async () => { count += 1; unpacking(); await held; } });
    const first = assert.rejects(world.start("first.gguf"), /was stopped/);
    await began;
    const second = world.start("second.gguf");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(count, 1);
    release();
    await first;
    await second;
    assert.deepEqual([count, world.asked.length, world.launched.length, world.runner.current.modelPath], [unpacked, files, 1, "second.gguf"]);
    await world.done();
  }
});

test("runner: stopping also ends the question about graphics devices", async () => {
  let asked;
  const began = new Promise((resolve) => (asked = resolve));
  const world = await fakeRunner(laptop, { sees: (build, signal) => new Promise((resolve) => { signal.addEventListener("abort", () => resolve(null)); asked(); }) });
  const start = assert.rejects(world.start(), /was stopped/);
  await began;
  await world.runner.stop();
  await start;
  assert.deepEqual(world.launched, []);
  await world.done();
});

test("core: a card the program cannot reach changes the suggestion and is explained", async () => {
  const dataDir = await tmp();
  await mkdir(path.join(dataDir, "models"), { recursive: true });
  await writeFile(path.join(dataDir, "models", MODELS[1].file), "stand-in");
  const computer = { ...laptop, gpu: { ...laptop.gpu, vramGb: 8 } };
  let card = false;
  const asked = [];
  const makeRunner = ({ onStatus }) => {
    let current = null;
    return { async start({ onCard }) { asked.push(onCard); current = { baseUrl: "http://127.0.0.1:1" }; onStatus({ state: "ready", card, note: card ? null : "why" }); return current; }, async stop() { current = null; }, get current() { return current; } };
  };
  const core = await createCore({ dataDir, hardware: computer, makeRunner });
  const changes = [];
  core.on((e) => e.type === "system.changed" && changes.push(e));
  let info = await core.call("system.info");
  assert.deepEqual([info.recommended, info.cardNote], ["qwen3.5-9b", null]);
  await core.call("engine.start", { modelId: MODELS[1].id });
  info = await core.call("system.info");
  assert.deepEqual([info.recommended, info.cardNote, info.gpu.usable], ["qwen3.5-4b", "why", false]);
  assert.deepEqual(changes.map((e) => [e.cardNote, e.gpu.usable]), [["why", false]]);
  assert.deepEqual(await core.call("engine.status"), { state: "ready", modelId: MODELS[1].id });
  assert.equal((await core.call("models.list"))[2].fit, "slow");
  // Once the card is in reach again, so is the larger model.
  card = true;
  await core.call("engine.stop");
  await core.call("engine.start", { modelId: MODELS[1].id });
  info = await core.call("system.info");
  assert.deepEqual([info.recommended, info.cardNote, changes.length], ["qwen3.5-9b", null, 2]);
  // Each start asks for the whole model on the card, whatever was found the time before: the runner looks again.
  assert.deepEqual(asked, [true, true]);
  assert.equal(computer.gpu.usable, undefined);
  await core.close();

  // A very old driver is not counted on, and the note does not claim more than is known before a model is started.
  const old = await createCore({ dataDir, hardware: { ...withDriver("472.12", 0), gpu: { ...computer.gpu, driver: "472.12", cuda: 0 } }, makeRunner });
  info = await old.call("system.info");
  assert.equal(info.recommended, "qwen3.5-4b");
  assert.match(info.cardNote, /driver on this computer \(472\.12\) is old.*may not be able to use/);
  assert.doesNotMatch(info.cardNote, /processor/);
  await old.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("runner: every build of the release has a checksum", () => {
  for (const computer of [laptop, withDriver("566.07", 12), mac, { platform: "win32", arch: "arm64" }, { platform: "darwin", arch: "x64" }, { platform: "linux", arch: "x64" }, { platform: "linux", arch: "arm64" }]) {
    for (const asset of runnerAssets(computer).flatMap((a) => [a, ...(a.extra || [])])) assert.match(asset.sha256 || "", /^[0-9a-f]{64}$/, asset.name);
  }
});
