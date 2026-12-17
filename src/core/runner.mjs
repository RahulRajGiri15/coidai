// The model runner: the official llama.cpp server program. The app fetches
// the build that suits this computer once, then starts and stops it in the
// background. It only listens on this computer (127.0.0.1).

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, rm, writeFile, readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { downloadFile } from "./download.mjs";

// One known release, so every user gets the same, tested runner.
export const RUNNER_TAG = "b13171";
const RELEASES = "https://github.com/ggml-org/llama.cpp/releases/download";

// What each file of this release must hash to. A file that does not match is never unpacked or run.
const RUNNER_SHA256 = {
  "cudart-llama-bin-win-cuda-13.5-x64.zip": "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba",
  "llama-b13171-bin-macos-arm64.tar.gz": "2aabc6be47f7287c30c734c6af2118a765b8e1db17bde84af3a34c134561d84b",
  "llama-b13171-bin-macos-x64.tar.gz": "bae9cd399cb4d676a85c736edbc7c0ef4e186a5be615efd0b8d17bdaaff04b86",
  "llama-b13171-bin-ubuntu-arm64.tar.gz": "3e4742f96a224d3e28f5eddb9e35dbe69927e63f9abde50fd42231038c4e237d",
  "llama-b13171-bin-ubuntu-vulkan-arm64.tar.gz": "ca976ee4314b0555021d4592864b46f0529731bb13defbcd88d3b035d03c139f",
  "llama-b13171-bin-ubuntu-vulkan-x64.tar.gz": "40233e459624654c2d05cc4e43df51c3072be4ac255e3d83e69380fe1a2708b0",
  "llama-b13171-bin-ubuntu-x64.tar.gz": "9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b",
  "llama-b13171-bin-win-cpu-arm64.zip": "ce9979d10ef19cda45ffcec16fe32ccb390ab25b3316ddf2ccf4246cbbd12c98",
  "llama-b13171-bin-win-cpu-x64.zip": "5d91f747a77f5418ba825ec7f6b7a51c31fdbada720a51ad6ba3c3982525fbef",
  "llama-b13171-bin-win-cuda-13.5-x64.zip": "a3dda258640781774c571ad944708a854f8058970c5a64494c8e9af7d13b106a",
  "llama-b13171-bin-win-vulkan-arm64.zip": "4c2ad3b5f810514ab27c8ff7de22aa9d43df7abda6717867481056d79605c225",
  "llama-b13171-bin-win-vulkan-x64.zip": "71436f810fce3195ce5f90603184cc14da31f5401c60d1624ef8c723ff74a0cd",
};

/**
 * Runner builds to try for a computer, best first. A build can need a second
 * file (`extra`) unpacked beside it.
 */
export function runnerAssets({ platform, arch, gpu }, tag = RUNNER_TAG) {
  const file = (name) => ({ name, url: `${RELEASES}/${tag}/${name}`, sha256: tag === RUNNER_TAG ? RUNNER_SHA256[name] : undefined });
  const builds = [];
  // An NVIDIA card is only reached through NVIDIA's own build: on laptops
  // with two graphics chips the general build sees just the built-in one.
  if (platform === "win32" && arch === "x64" && gpu?.vendor === "nvidia") {
    builds.push({ ...file(`llama-${tag}-bin-win-cuda-13.5-x64.zip`), extra: [file("cudart-llama-bin-win-cuda-13.5-x64.zip")] });
  }
  const names = {
    "win32-x64": [`llama-${tag}-bin-win-vulkan-x64.zip`, `llama-${tag}-bin-win-cpu-x64.zip`],
    "win32-arm64": [`llama-${tag}-bin-win-vulkan-arm64.zip`, `llama-${tag}-bin-win-cpu-arm64.zip`],
    "darwin-arm64": [`llama-${tag}-bin-macos-arm64.tar.gz`],
    "darwin-x64": [`llama-${tag}-bin-macos-x64.tar.gz`],
    "linux-x64": [`llama-${tag}-bin-ubuntu-vulkan-x64.tar.gz`, `llama-${tag}-bin-ubuntu-x64.tar.gz`],
    "linux-arm64": [`llama-${tag}-bin-ubuntu-vulkan-arm64.tar.gz`, `llama-${tag}-bin-ubuntu-arm64.tar.gz`],
  }[`${platform}-${arch}`];
  return [...builds, ...(names || []).map(file)];
}

const exists = (file) => access(file).then(() => true, () => false);

async function findServer(dir) {
  const wanted = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const walk = async (folder, depth) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isFile() && entry.name === wanted) return full;
      if (entry.isDirectory() && depth < 4) {
        const found = await walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return (await exists(dir)) ? walk(dir, 0) : null;
}

function extract(archive, dest) {
  // `tar` ships with Windows 10+, macOS and Linux, and also opens .zip files
  // on Windows and macOS.
  return new Promise((resolve, reject) => {
    // On Windows, name the system's own tar: another tar earlier on the path
    // (Git installs one) cannot open .zip files or paths that start "C:".
    const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    const child = spawn(tar, ["-xf", archive, "-C", dest], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`Could not unpack the runner: ${stderr.trim() || code}`))));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function createRunner({ dir, hardware, fetchImpl = fetch, onStatus = () => {} }) {
  let child = null;
  let current = null; // { modelPath, port, baseUrl }

  const variantFile = path.join(dir, "variant.json");

  /** Fetches the runner if it is not there yet. `skip` leaves out builds that failed to start. */
  async function ensure({ signal, skip = [] } = {}) {
    const root = path.join(dir, RUNNER_TAG);
    let saved = null;
    try {
      saved = JSON.parse(await readFile(variantFile, "utf8"));
    } catch {
      saved = null;
    }
    // Builds that failed to start here before are not tried again.
    const failed = saved?.tag === RUNNER_TAG ? saved.failed || [] : [];
    const assets = runnerAssets(hardware).filter((asset) => !skip.includes(asset.name) && !failed.includes(asset.name));
    if (!assets.length) throw new Error("There is no model runner for this kind of computer yet.");
    const asset = assets[0];
    const have = await findServer(root);
    // Keep what is installed only while it is the best build for this computer.
    if (have && saved?.name === asset.name) return { server: have, name: saved.name };
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    onStatus({ state: "downloading-runner", received: 0, total: 0 });
    for (const piece of [asset, ...(asset.extra || [])]) {
      const archive = path.join(dir, piece.name);
      await downloadFile({
        url: piece.url,
        sha256: piece.sha256,
        dest: archive,
        signal,
        fetchImpl,
        onProgress: (progress) => onStatus({ state: "downloading-runner", ...progress }),
      });
      await extract(archive, root);
      await rm(archive, { force: true });
    }
    await writeFile(variantFile, JSON.stringify({ name: asset.name, tag: RUNNER_TAG, failed }));
    const server = await findServer(root);
    if (!server) throw new Error("The runner was downloaded but its program file is missing.");
    return { server, name: asset.name };
  }

  async function markFailed(names) {
    try {
      const saved = JSON.parse(await readFile(variantFile, "utf8"));
      await writeFile(variantFile, JSON.stringify({ ...saved, failed: [...new Set([...(saved.failed || []), ...names])] }));
    } catch {
      // The next start tries the builds again.
    }
  }

  // Each start and each stop takes the next turn. A start that is no longer
  // the latest one gives up without touching the process that replaced it.
  let turn = 0;
  let working = null; // AbortController of the start under way
  const STOPPED = "The model was stopped before it finished loading.";

  async function waitUntilReady(baseUrl, signal, proc, state) {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (state.exited) {
        const error = new Error("The model could not load on this computer. It may need more memory than is free: close other programs, or choose a smaller model.");
        error.wrongBuild = state.quick;
        throw error;
      }
      if (child !== proc) throw new Error(STOPPED);
      try {
        const response = await fetchImpl(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return;
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("The model took too long to load. Try again, or choose a smaller model.");
  }

  const pidFile = path.join(dir, "runner.pid");

  // A runner left behind by a crash keeps several GB of memory: stop it
  // before starting another. Only a process that still has the runner's
  // name is touched, since the number may have been given to something else.
  let reaped = false;
  async function reapLeftover() {
    if (reaped) return;
    reaped = true;
    try {
      const pid = Number(await readFile(pidFile, "utf8"));
      if (!Number.isInteger(pid) || pid <= 0) return;
      const name = await new Promise((resolve) => {
        const [program, args] = process.platform === "win32" ? ["tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]] : ["ps", ["-p", String(pid), "-o", "comm="]];
        execFile(program, args, { windowsHide: true, timeout: 5000 }, (error, stdout) => resolve(error ? "" : String(stdout)));
      });
      if (/llama-server/i.test(name)) process.kill(pid);
    } catch {
      // Nothing was left behind.
    }
    await rm(pidFile, { force: true });
  }

  async function launch(server, { modelPath, contextTokens, onCard }, signal, mine) {
    const port = await freePort();
    // Only this app may use the model: a web page open on this computer does not know the key.
    const apiKey = randomUUID();
    const args = ["-m", modelPath, "--host", "127.0.0.1", "--port", String(port), "-c", String(contextTokens || 8192), "--jinja",
      // One conversation at a time gets the whole context.
      "--parallel", "1",
      // Small models spend a long time "thinking" before the first word and
      // can use up the whole answer doing it, so they answer directly.
      "--reasoning", "off",
      // A model that fits on the graphics card goes there whole. Measured on
      // a 4 GB card with a 3 GB model: 44 tokens a second whole, 14 when the
      // runner's own cautious split is used. Otherwise the runner splits the
      // model between card and memory, keeping a small margin free.
      ...(onCard ? ["-ngl", "all"] : ["-fitt", "256"]),
    ];
    const proc = spawn(server, args, { cwd: path.dirname(server), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LLAMA_API_KEY: apiKey } });
    child = proc;
    const began = Date.now();
    const state = { exited: false, quick: false };
    proc.stdout.on("data", () => {});
    proc.stderr.on("data", () => {});
    const gone = () => {
      state.exited = true;
      // A build this computer cannot run stops at once; a model that does not fit stops later, while loading.
      state.quick = Date.now() - began < 4000;
      if (child !== proc) return;
      child = null;
      current = null;
      forgetPid(proc.pid);
      if (mine === turn) onStatus({ state: "stopped" });
    };
    proc.on("close", gone);
    proc.on("error", gone);
    if (proc.pid) await writeFile(pidFile, String(proc.pid)).catch(() => {});
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitUntilReady(baseUrl, signal, proc, state);
    if (child !== proc) throw new Error(STOPPED);
    current = { modelPath, port, baseUrl, apiKey };
    return current;
  }

  /** Makes sure the given model is loaded and answering. */
  async function start({ modelPath, contextTokens, onCard = false, signal: given }) {
    if (current?.modelPath === modelPath && child) return current;
    const mine = ++turn;
    // Stopping, or starting another model, also ends a runner download under way.
    working?.abort();
    const mineWork = (working = new AbortController());
    const signal = given ? AbortSignal.any([given, mineWork.signal]) : mineWork.signal;
    await halt();
    await reapLeftover();
    const skip = [];
    for (;;) {
      let server, name;
      try {
        ({ server, name } = await ensure({ signal, skip }));
      } catch (error) {
        if (mine !== turn) throw new Error(STOPPED);
        throw error;
      }
      if (mine !== turn) throw new Error(STOPPED);
      onStatus({ state: "loading" });
      try {
        const info = await launch(server, { modelPath, contextTokens, onCard }, signal, mine);
        if (mine !== turn) throw new Error(STOPPED);
        // A build is only marked as not working here once another build has loaded the same model.
        if (skip.length) await markFailed(skip);
        onStatus({ state: "ready" });
        return info;
      } catch (error) {
        if (mine !== turn) throw new Error(STOPPED);
        await halt();
        signal?.throwIfAborted();
        // A graphics build can stop at once on a computer without the right
        // drivers: fall back to the next build. Anything else (too slow, too
        // little memory) is not the build's fault.
        if (!error.wrongBuild) throw error;
        skip.push(name);
        if (!runnerAssets(hardware).some((asset) => !skip.includes(asset.name))) throw error;
      }
    }
  }

  // The note of the running process is removed only while it still names that process.
  async function forgetPid(pid) {
    try {
      if ((await readFile(pidFile, "utf8")) === String(pid)) await rm(pidFile, { force: true });
    } catch {
      // Already gone.
    }
  }

  function halt() {
    const running = child;
    child = null;
    current = null;
    if (!running) return Promise.resolve();
    return new Promise((resolve) => {
      running.once("close", resolve);
      running.kill();
      setTimeout(resolve, 3000).unref();
    }).then(() => forgetPid(running.pid));
  }

  /** Stops the model, and any start that is still under way. */
  function stop() {
    turn++;
    working?.abort();
    return halt();
  }

  return { start, stop, get current() { return current; } };
}
