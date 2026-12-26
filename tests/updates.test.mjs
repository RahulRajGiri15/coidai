// Tests for the daily question "is there a newer version?". Nothing here
// reaches the internet: the answers come from stand-ins on this computer.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";

import { createUpdates, isNewer, parseVersion, DOWNLOAD_PAGE, LATEST_URL } from "../src/core/updates.mjs";
import { MODELS } from "../src/core/catalog.mjs";
import { createCore } from "../src/core/core.mjs";

const HOUR = 3_600_000;
const answer = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const offline = (code) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

/** An app at version 0.1.5 on Windows; `say` is what the server answers, `time` the clock. */
function app({ say = () => answer({ windows: "0.2.0" }), version = "0.1.5", platform = "win32", saved = {}, timeoutMs } = {}) {
  const box = { say, saved, time: 1_800_000_000_000, asked: [] };
  box.open = (as = version) =>
    createUpdates({
      version: as,
      platform,
      timeoutMs,
      now: () => box.time,
      read: () => box.saved,
      write: async (change) => void (box.saved = { ...box.saved, ...change }),
      fetchImpl: async (url, init) => {
        box.asked.push({ url, init });
        return box.say(init);
      },
    });
  return box;
}

test("versions: only a plain three-part number counts, compared part by part", () => {
  assert.deepEqual(parseVersion("0.10.2"), [0, 10, 2]);
  for (const junk of ["", "1", "0.2", "v0.2.0", "0.2.0-beta", "0.2.0.1", " 0.2.0", "0.2.0\n", "0.2.x", "9999999.0.0", 2, null, undefined, ["0.2.0"], {}]) assert.equal(parseVersion(junk), null, JSON.stringify(junk));

  for (const [next, now] of [["0.1.1", "0.1.0"], ["0.2.0", "0.1.9"], ["0.1.10", "0.1.9"], ["1.0.0", "0.99.99"]]) {
    assert.equal(isNewer(next, now), true, `${next} after ${now}`);
    assert.equal(isNewer(now, next), false, `${now} after ${next}`);
  }
  assert.equal(isNewer("0.1.0", "0.1.0"), false);
  assert.equal(isNewer("nonsense", "0.1.0"), false);
  assert.equal(isNewer("0.2.0", null), false);
});

test("updates: a newer version is shown, the same or an older one is not", async () => {
  for (const [latest, newer] of [["0.2.0", "0.2.0"], ["0.1.5", null], ["0.1.4", null]]) {
    const box = app({ say: () => answer({ windows: latest }) });
    assert.deepEqual(await box.open().check(), { page: DOWNLOAD_PAGE, newer }, latest);
  }
  assert.equal(DOWNLOAD_PAGE, "https://coidai.coidcompany.com/desktop");
});

test("updates: each system reads its own number, and one that is not offered hears nothing", async () => {
  const say = () => answer({ windows: "0.2.0", mac: "0.3.0" });
  assert.equal((await app({ say }).open().check()).newer, "0.2.0");
  assert.equal((await app({ say, platform: "darwin" }).open().check()).newer, "0.3.0");
  assert.equal((await app({ say, platform: "linux" }).open().check()).newer, null);
});

test("updates: a broken answer shows nothing, and does not forget what was known", async () => {
  const broken = [["<html>Not found</html>", 404], [{ windows: "0.9.0" }, 500], ["<html>Hello</html>"], [""], ["null"], ["[]"], ['"0.9.0"'], [{}], [{ windows: 9 }], [{ windows: "0.9" }], [{ windows: "v0.9.0" }], [{ windows: { toString: "0.9.0" } }], [{ windows: "0.9.0<b>" }]];
  for (const [index, reply] of broken.entries()) {
    const box = app({ say: () => answer(...reply) });
    assert.equal((await box.open().check()).newer, null, `answer ${index}`);
    assert.equal(box.saved.askedAt, box.time, `answer ${index} uses up the day`);
    box.saved = { latest: "0.2.0" };
    assert.equal((await box.open().check()).newer, "0.2.0", `answer ${index}, with a version known from before`);
  }
});

test("updates: a file saved with an invisible mark at its start is still read", async () => {
  assert.equal((await app({ say: () => answer('\uFEFF{ "windows": "0.2.0" }\r\n') }).open().check()).newer, "0.2.0");
});

test("updates: with no connection it says nothing and asks again at the next start", async () => {
  const box = app();
  for (const code of ["ENOTFOUND", "ENETUNREACH", "ECONNREFUSED"]) {
    box.say = () => Promise.reject(offline(code));
    assert.equal((await box.open().check()).newer, null);
    assert.equal(box.saved.askedAt, undefined, code);
  }
  box.say = () => answer({ windows: "0.2.0" });
  assert.equal((await box.open().check()).newer, "0.2.0");
  assert.equal(box.asked.length, 4);
  // Offline on a later day: the version found before is still shown, and the day is not used up.
  const last = box.saved.askedAt;
  box.time += 25 * HOUR;
  box.say = () => Promise.reject(offline("EAI_AGAIN"));
  assert.equal((await box.open().check()).newer, "0.2.0");
  assert.equal(box.saved.askedAt, last);
});

test("updates: a server that may have been reached is not asked again that day", async () => {
  const cut = app({ say: () => Promise.reject(offline("ECONNRESET")) });
  await cut.open().check();
  await cut.open().check();
  assert.equal(cut.asked.length, 1);

  // One that never answers is given up on.
  const silent = app({ timeoutMs: 50, say: ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))) });
  const alive = setTimeout(() => {}, 5000);
  assert.equal((await silent.open().check()).newer, null);
  clearTimeout(alive);
  await silent.open().check();
  assert.equal(silent.asked.length, 1);
});

test("updates: it asks at most once a day, also across restarts", async () => {
  const box = app();
  const first = box.open();
  // Two screens asking at the same moment share one question.
  const both = await Promise.all([first.check(), first.check()]);
  assert.deepEqual(both.map((reply) => reply.newer), ["0.2.0", "0.2.0"]);
  await first.check();
  box.time += 23 * HOUR;
  assert.equal((await box.open().check()).newer, "0.2.0");
  assert.equal(box.asked.length, 1);
  box.time += HOUR;
  await box.open().check();
  assert.equal(box.asked.length, 2);
  // A clock that was far ahead and is then put right does not stop the question.
  box.time -= 400 * 24 * HOUR;
  await box.open().check();
  assert.equal(box.asked.length, 3);
});

test("updates: a hidden version stays hidden, the one after it is shown", async () => {
  const box = app();
  const updates = box.open();
  assert.equal((await updates.check()).newer, "0.2.0");
  assert.equal((await updates.hide("0.2.0")).newer, null);
  box.time += 25 * HOUR;
  assert.equal((await box.open().check()).newer, null);
  box.time += 25 * HOUR;
  box.say = () => answer({ windows: "0.2.1" });
  assert.equal((await box.open().check()).newer, "0.2.1");
  // Junk is not remembered as a hidden version.
  await updates.hide("everything");
  await updates.hide(undefined);
  assert.equal(box.saved.hidden, "0.2.0");
});

test("updates: a version that is taken back is no longer shown", async () => {
  const box = app();
  assert.equal((await box.open().check()).newer, "0.2.0");
  box.time += 25 * HOUR;
  box.say = () => answer({ windows: "0.1.5" });
  assert.equal((await box.open().check()).newer, null);
});

test("updates: once the new version is installed the line is gone, without asking", async () => {
  const box = app();
  assert.equal((await box.open().check()).newer, "0.2.0");
  assert.equal((await box.open("0.2.0").check()).newer, null);
  assert.equal(box.asked.length, 1);
});

test("updates: once the app is closing it neither asks nor saves", async () => {
  const box = app();
  const updates = box.open();
  await updates.close();
  assert.equal((await updates.check()).newer, null);
  await updates.hide("0.2.0");
  assert.deepEqual([box.asked.length, box.saved], [0, {}]);
});

test("updates: an app that does not know its own version never asks", async () => {
  for (const version of [undefined, null, "", "dev"]) {
    let asked = 0;
    const updates = createUpdates({ version, read: () => ({}), write: async () => {}, fetchImpl: async () => { asked += 1; return answer({}); } });
    assert.equal((await updates.check()).newer, null);
    assert.equal(asked, 0);
  }
});

test("updates: the request goes to COID's own address and says nothing about the user", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (server.endless) {
        // Never ends by itself: the app has to stop reading.
        const more = setInterval(() => (res.destroyed ? clearInterval(more) : res.write(" ".repeat(4000))), 5);
      } else if (req.url === "/moved") res.writeHead(200).end('{"windows":"9.9.9"}');
      else if (server.moved) res.writeHead(302, { location: "/moved" }).end();
      else res.writeHead(200, { "set-cookie": "id=1" }).end('{"windows":"0.2.0"}');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const box = app();
  box.say = (init) => fetch(`http://127.0.0.1:${server.address().port}/coid-ai/latest.json`, init);
  try {
    assert.equal((await box.open().check()).newer, "0.2.0");
    box.time += 25 * HOUR;
    await box.open().check();
    assert.equal(box.asked[0].url, LATEST_URL);
    assert.equal(LATEST_URL, "https://downloads.coidcompany.com/coid-ai/latest.json");
    assert.equal(seen.length, 2);
    for (const request of seen) {
      assert.deepEqual([request.method, request.url, request.body], ["GET", "/coid-ai/latest.json", ""]);
      // Only what every copy of the app sends, whoever uses it: no cookie, version, system or language.
      const usual = ["accept", "accept-encoding", "accept-language", "cache-control", "connection", "host", "pragma", "sec-fetch-mode", "user-agent"];
      assert.deepEqual(Object.keys(request.headers).filter((name) => !usual.includes(name)), []);
      assert.deepEqual([request.headers["user-agent"], request.headers["accept-language"]], ["node", "*"]);
    }
    // An answer that points elsewhere is not followed.
    server.moved = true;
    box.time += 25 * HOUR;
    box.saved = {};
    assert.equal((await box.open().check()).newer, null);
    assert.equal(seen.some((request) => request.url === "/moved"), false);
    // One that never ends is cut off long before the time limit.
    server.endless = true;
    box.time += 25 * HOUR;
    const started = Date.now();
    assert.equal((await box.open().check()).newer, null);
    assert.ok(Date.now() - started < 5000);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------- inside the app's core ----------

const computer = { platform: "win32", arch: "x64", ramGb: 15.4, gpu: null, freeDiskGb: 90 };
const makeRunner = () => ({ async start() {}, async stop() {}, get current() { return null; } });

test("core: what was found and hidden is remembered beside the other settings", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  let asked = 0;
  const open = (version) => createCore({ dataDir, version, hardware: computer, makeRunner, fetchImpl: async () => { asked += 1; return answer({ windows: "0.2.0" }); } });
  try {
    let core = await open("0.1.5");
    assert.equal((await core.call("system.info")).version, "0.1.5");
    await core.call("settings.set", { web: false });
    assert.equal((await core.call("updates.check")).newer, "0.2.0");
    await core.close();
    const saved = JSON.parse(await readFile(path.join(dataDir, "settings.json"), "utf8"));
    assert.deepEqual([saved.web, saved.updates.latest], [false, "0.2.0"]);

    core = await open("0.1.5");
    assert.equal((await core.call("updates.check")).newer, "0.2.0");
    await core.call("updates.hide", { version: "0.2.0" });
    await core.close();
    core = await open("0.1.5");
    assert.deepEqual(await core.call("updates.check"), { page: DOWNLOAD_PAGE, newer: null });
    assert.equal((await core.call("settings.get")).web, false);
    assert.equal(asked, 1);
    await core.close();

    // The preview and the tests give no version, so they never reach the server.
    core = await open(undefined);
    assert.equal((await core.call("updates.check")).newer, null);
    assert.equal(asked, 1);
    await core.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("core: settings saved at the same moment leave one whole file with the last choice", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  try {
    const core = await createCore({ dataDir, version: "0.1.5", hardware: computer, makeRunner });
    // A long and a short one, so that a mix of two saves would not be readable.
    for (let round = 0; round < 25; round += 1) {
      const last = round % 2 ? "1.0.0" : "999999.999999.999999";
      await Promise.all(["999999.999999.999999", "1.0.0", "999999.999999.999999", last].map((version) => core.call("updates.hide", { version })));
      assert.equal(JSON.parse(await readFile(path.join(dataDir, "settings.json"), "utf8")).updates.hidden, last);
    }
    await core.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("core: a save that fails leaves the settings from before in place", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  const file = path.join(dataDir, "settings.json");
  try {
    const core = await createCore({ dataDir, version: "0.1.5", hardware: computer, makeRunner });
    await core.call("settings.set", { web: false });
    await mkdir(`${file}.tmp`); // in the way of the next save
    await assert.rejects(core.call("settings.set", { web: true }));
    assert.equal(JSON.parse(await readFile(file, "utf8")).web, false);
    assert.equal((await core.call("settings.get")).web, false);
    // One failed save does not hold up the ones after it.
    await rm(`${file}.tmp`, { recursive: true });
    await core.call("updates.hide", { version: "0.2.0" });
    assert.equal(JSON.parse(await readFile(file, "utf8")).updates.hidden, "0.2.0");
    assert.deepEqual((await readdir(dataDir)).filter((name) => name.endsWith(".tmp")), []);
    await core.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("core: on Windows a settings file held by another program is tried again", { skip: process.platform !== "win32" }, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  const file = path.join(dataDir, "settings.json");
  try {
    // A folder in its place gives the same refusal as a file that is held.
    await mkdir(file);
    const core = await createCore({ dataDir, version: "0.1.5", hardware: computer, makeRunner });
    const save = core.call("settings.set", { web: false });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok((await stat(file)).isDirectory());
    await rmdir(file);
    await save;
    assert.equal(JSON.parse(await readFile(file, "utf8")).web, false);
    await core.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("core: a model or folder in use works, also when it cannot be remembered for next time", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  try {
    await mkdir(path.join(dataDir, "models"));
    await writeFile(path.join(dataDir, "models", MODELS[0].file), "stand-in");
    await mkdir(path.join(dataDir, "settings.json.tmp")); // in the way of every save
    const running = ({ onStatus }) => ({ ...makeRunner(), async start() { onStatus({ state: "ready" }); }, get current() { return { baseUrl: "http://127.0.0.1:1" }; } });
    const folder = path.join(dataDir, "project");
    await mkdir(folder);
    const core = await createCore({ dataDir, hardware: computer, makeRunner: running, pickFolder: async () => folder });
    assert.equal((await core.call("engine.start", { modelId: MODELS[0].id })).state, "ready");
    assert.equal((await core.call("engine.status")).state, "ready");
    assert.equal((await core.call("coding.choose")).folder.path, await realpath(folder));
    await core.call("models.remove", { id: MODELS[0].id });
    assert.equal((await core.call("models.list"))[0].status, "missing");
    await core.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("core: quitting and removing everything wait for a save under way", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  const file = path.join(dataDir, "settings.json");
  try {
    let core = await createCore({ dataDir, hardware: computer, makeRunner });
    let save = core.call("settings.set", { web: false });
    await core.close();
    assert.equal(JSON.parse(await readFile(file, "utf8")).web, false);
    await save;

    // Here the save starts as late as it can: while the model program is being stopped.
    save = null;
    const saving = () => ({ ...makeRunner(), async stop() { save ||= core.call("settings.set", { web: true }); } });
    core = await createCore({ dataDir, hardware: computer, makeRunner: saving });
    await core.call("data.clear", { confirm: "remove everything" });
    await save;
    for (const name of [file, `${file}.tmp`]) await assert.rejects(stat(name), { code: "ENOENT" });
    await core.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

/** A server that answers only after being told to stop, as a late reply would. */
function lateServer() {
  let reached;
  const waiting = new Promise((resolve) => (reached = resolve));
  const fetchImpl = (_url, { signal }) => new Promise((resolve) => {
    reached();
    signal.addEventListener("abort", () => setTimeout(() => resolve(answer({ windows: "0.2.0" })), 30));
  });
  return { waiting, fetchImpl };
}

test("core: quitting ends a question under way, and its late answer is not saved", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  const { waiting, fetchImpl } = lateServer();
  try {
    const core = await createCore({ dataDir, version: "0.1.5", hardware: computer, makeRunner, fetchImpl });
    const check = core.call("updates.check");
    await waiting;
    await core.close();
    assert.equal((await check).newer, null);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(dataDir, "settings.json"), "utf8")).updates), ["askedAt"]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("core: removing everything ends a question under way and leaves no settings behind", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-test-"));
  const { waiting, fetchImpl } = lateServer();
  try {
    const core = await createCore({ dataDir, version: "0.1.5", hardware: computer, makeRunner, fetchImpl });
    const check = core.call("updates.check");
    await waiting;
    await core.call("data.clear", { confirm: "remove everything" });
    assert.equal((await check).newer, null);
    await core.call("updates.hide", { version: "0.2.0" });
    for (const name of ["settings.json", "settings.json.tmp"]) await assert.rejects(stat(path.join(dataDir, name)), { code: "ENOENT" });
    await core.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
