// The model runner: the official llama.cpp server program. The app fetches
// the build that suits this computer once, then starts and stops it in the
// background. It only listens on this computer (127.0.0.1).

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, rename, rm, writeFile, readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { diskError, downloadFile, DownloadError, sha256File, sizeOf } from "./download.mjs";
import { freeBytes } from "./hardware.mjs";

// One known release, so every user gets the same, tested runner.
export const RUNNER_TAG = "b13171";
const RELEASES = "https://github.com/ggml-org/llama.cpp/releases/download";

// What each file of this release must hash to. A file that does not match is never unpacked or run.
const RUNNER_SHA256 = {
  "cudart-llama-bin-win-cuda-12.4-x64.zip": "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
  "cudart-llama-bin-win-cuda-13.5-x64.zip": "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba",
  "llama-b13171-bin-macos-arm64.tar.gz": "2aabc6be47f7287c30c734c6af2118a765b8e1db17bde84af3a34c134561d84b",
  "llama-b13171-bin-macos-x64.tar.gz": "bae9cd399cb4d676a85c736edbc7c0ef4e186a5be615efd0b8d17bdaaff04b86",
  "llama-b13171-bin-ubuntu-arm64.tar.gz": "3e4742f96a224d3e28f5eddb9e35dbe69927e63f9abde50fd42231038c4e237d",
  "llama-b13171-bin-ubuntu-vulkan-arm64.tar.gz": "ca976ee4314b0555021d4592864b46f0529731bb13defbcd88d3b035d03c139f",
  "llama-b13171-bin-ubuntu-vulkan-x64.tar.gz": "40233e459624654c2d05cc4e43df51c3072be4ac255e3d83e69380fe1a2708b0",
  "llama-b13171-bin-ubuntu-x64.tar.gz": "9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b",
  "llama-b13171-bin-win-cpu-arm64.zip": "ce9979d10ef19cda45ffcec16fe32ccb390ab25b3316ddf2ccf4246cbbd12c98",
  "llama-b13171-bin-win-cpu-x64.zip": "5d91f747a77f5418ba825ec7f6b7a51c31fdbada720a51ad6ba3c3982525fbef",
  "llama-b13171-bin-win-cuda-12.4-x64.zip": "eeb76673d161f9711eccc069628d922ed2e21447f9204908a8b51c48bf07207b",
  "llama-b13171-bin-win-cuda-13.5-x64.zip": "a3dda258640781774c571ad944708a854f8058970c5a64494c8e9af7d13b106a",
  "llama-b13171-bin-win-vulkan-arm64.zip": "4c2ad3b5f810514ab27c8ff7de22aa9d43df7abda6717867481056d79605c225",
  "llama-b13171-bin-win-vulkan-x64.zip": "71436f810fce3195ce5f90603184cc14da31f5401c60d1624ef8c723ff74a0cd",
};

/** Whether this computer's graphics card is reached through NVIDIA's own build. */
export const usesCuda = ({ platform, arch, gpu }) => platform === "win32" && arch === "x64" && gpu?.vendor === "nvidia";

/**
 * Runner builds to try for a computer, best first. A build can need a second
 * file (`extra`) unpacked beside it, and free space to put it in while the
 * old one is still there (`needBytes`). `alsoGood` names other builds that
 * serve as well: one that is already installed is not replaced.
 */
export function runnerAssets({ platform, arch, gpu }, tag = RUNNER_TAG) {
  const file = (name) => ({ name, url: `${RELEASES}/${tag}/${name}`, sha256: tag === RUNNER_TAG ? RUNNER_SHA256[name] : undefined });
  const builds = [];
  // An NVIDIA card is only reached through NVIDIA's own build: on laptops
  // with two graphics chips the general build sees just the built-in one.
  // It comes in two families. The newer one starts on an older driver too,
  // but then finds no card and quietly works on the processor.
  const cuda = (version) => ({ ...file(`llama-${tag}-bin-win-cuda-${version}-x64.zip`), extra: [file(`cudart-llama-bin-win-cuda-${version}-x64.zip`)], needBytes: 2.5e9 });
  if (usesCuda({ platform, arch, gpu }) && gpu.cuda !== 0) {
    // With an unknown driver the older family is the safe choice: every driver that runs the newer one runs it as well.
    builds.push(gpu.cuda >= 13 ? { ...cuda("13.5"), alsoGood: [cuda("12.4").name] } : cuda("12.4"));
  }
  const names = {
    "win32-x64": [`llama-${tag}-bin-win-vulkan-x64.zip`, `llama-${tag}-bin-win-cpu-x64.zip`],
    "win32-arm64": [`llama-${tag}-bin-win-vulkan-arm64.zip`, `llama-${tag}-bin-win-cpu-arm64.zip`],
    "darwin-arm64": [`llama-${tag}-bin-macos-arm64.tar.gz`],
    "darwin-x64": [`llama-${tag}-bin-macos-x64.tar.gz`],
    "linux-x64": [`llama-${tag}-bin-ubuntu-vulkan-x64.tar.gz`, `llama-${tag}-bin-ubuntu-x64.tar.gz`],
    "linux-arm64": [`llama-${tag}-bin-ubuntu-vulkan-arm64.tar.gz`, `llama-${tag}-bin-ubuntu-arm64.tar.gz`],
  }[`${platform}-${arch}`];
  builds.push(...(names || []).map(file));
  // A laptop can switch its card off to save power. NVIDIA's build still runs
  // then, so it is not thrown away for one start. Someone who takes an NVIDIA
  // card out for good also keeps that build, until "Remove everything".
  if (platform === "win32" && arch === "x64" && !gpu) builds[0].alsoGood = [cuda("13.5").name, cuda("12.4").name];
  return builds;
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

/** The names of the graphics devices in the program's own list. */
export function parseDevices(text) {
  return [...String(text || "").matchAll(/^\s+[A-Za-z]+\d+:\s+(.+?)(?:\s+\(\d.*)?\s*$/gm)].map((match) => match[1]);
}

/** Asks a build which graphics devices it can use; null when it does not say. */
function listDevices(server, signal) {
  return new Promise((resolve) => {
    execFile(server, ["--list-devices"], { cwd: path.dirname(server), windowsHide: true, timeout: 30_000, signal }, (error, stdout) => {
      resolve(error || !/available devices/i.test(stdout) ? null : parseDevices(stdout));
    });
  });
}

/**
 * Why a graphics card is not used, in plain words. `looked` is false while no
 * build has searched for the card yet; `problem` is the reason the build for
 * this card could not be put in place, when that is the cause.
 */
export function cardNote({ platform, arch, gpu }, { looked = true, problem } = {}) {
  const slower = "so answers come from the processor and take longer.";
  if (usesCuda({ platform, arch, gpu }) && gpu.cuda === 0) {
    const update = "If NVIDIA has a newer driver for this card, install it, then close COID AI and open it again.";
    if (!looked) return `The graphics driver on this computer (${gpu.driver}) is old, and COID AI may not be able to use the ${gpu.name} with it. ${update}`;
    return `The graphics driver on this computer (${gpu.driver}) is too old for COID AI to use the ${gpu.name}, ${slower} ${update}`;
  }
  if (problem) return `COID AI could not set up the part that uses the ${gpu.name}, ${slower} ${problem} COID AI tries again the next time it opens.`;
  return `COID AI cannot reach the ${gpu.name}, ${slower} Updating the NVIDIA driver and restarting the computer usually fixes this.`;
}

const folderOf = (name) => name.replace(/\.(zip|tar\.gz)$/, "");

export function createRunner({ dir, hardware, fetchImpl = fetch, onStatus = () => {}, assetsFor = runnerAssets, unpack = extract, devicesOf = listDevices, freeSpace = freeBytes, spawnImpl = spawn }) {
  let child = null;
  let current = null; // { modelPath, port, baseUrl }

  // The note of which builds are finished, and which ones do not work with this graphics driver.
  const variantFile = path.join(dir, "variant.json");
  const driver = hardware.gpu?.driver ?? null;

  /** Reads the note. The build put in place last comes first in `builds`. */
  async function readNote() {
    let saved = null;
    try {
      saved = JSON.parse(await readFile(variantFile, "utf8"));
    } catch {
      saved = null;
    }
    if (saved?.tag !== RUNNER_TAG) return { builds: [], failed: [] };
    // Version 0.1.0 noted one build, in a folder named after the release; each build now has a folder of its own.
    const listed = Array.isArray(saved.builds) ? saved.builds : [{ name: saved.name, folder: RUNNER_TAG }];
    return {
      builds: listed
        .filter((build) => Object.hasOwn(RUNNER_SHA256, build?.name))
        .map(({ name, folder }) => ({ name, folder: folder === RUNNER_TAG ? RUNNER_TAG : folderOf(name) })),
      // Another driver may well run what failed before.
      failed: (saved.driver ?? null) === driver && Array.isArray(saved.failed) ? saved.failed : [],
    };
  }

  async function writeNote({ builds, failed }) {
    // Written beside it first, so a crash never leaves half a note.
    await writeFile(`${variantFile}.tmp`, JSON.stringify({ tag: RUNNER_TAG, builds, driver, failed }));
    await rename(`${variantFile}.tmp`, variantFile);
  }

  // One at a time: a start that was given up may still be unpacking.
  let settled = Promise.resolve();
  function inTurn(work) {
    const mine = settled.then(work);
    settled = mine.catch(() => {});
    return mine;
  }

  let gaveUp = null; // { name, problem } of a build that could not be put in place since the app opened

  /**
   * Fetches the runner if it is not there yet. `skip` leaves out builds that
   * failed to start. When a better build cannot be put in place an installed
   * one is used, and `problem` says why.
   */
  async function ensure({ signal, skip = [] }) {
    signal?.throwIfAborted();
    const { builds, failed } = await readNote();
    const works = (name) => !skip.includes(name) && !failed.includes(name);
    const assets = assetsFor(hardware).filter((asset) => works(asset.name));
    if (!assets.length) throw new Error("There is no model runner for this kind of computer yet.");
    const asset = assets[0];
    const ready = [];
    for (const { name, folder } of builds) {
      const server = works(name) ? await findServer(path.join(dir, folder)) : null;
      if (server) ready.push({ server, name });
    }
    // What is installed is used only while it is as good as the best build for this computer.
    const good = ready.find(({ name }) => name === asset.name) || ready.find(({ name }) => asset.alsoGood?.includes(name));
    if (good) return good;
    const have = ready[0];
    if (have && gaveUp?.name === asset.name) return { ...have, problem: gaveUp.problem };
    const folder = folderOf(asset.name);
    const root = path.join(dir, folder);
    const pieces = [asset, ...(asset.extra || [])].map((piece) => ({ ...piece, archive: path.join(dir, piece.name) }));
    const saved = pieces.flatMap(({ archive }) => [archive, `${archive}.part`]);
    let downloading = false;
    try {
      // The working build stays until the new one has run, so there must be room for both.
      if (have && asset.needBytes) {
        const already = (await Promise.all(saved.map(sizeOf))).reduce((sum, size) => sum + size, 0);
        if (((await freeSpace(dir)) ?? Infinity) + already < asset.needBytes) throw diskError(true);
      }
      onStatus({ state: "downloading-runner", received: 0, total: 0 });
      // Everything is fetched before anything is unpacked, so a piece that is complete is never fetched twice.
      downloading = true;
      for (const { url, sha256, archive } of pieces) {
        if (sha256 && (await sizeOf(archive)) && (await sha256File(archive)) === sha256) continue;
        await downloadFile({
          url,
          sha256,
          dest: archive,
          signal,
          fetchImpl,
          // With a working build at hand, a missing connection should not keep anyone waiting.
          ...(have ? { retries: 1 } : {}),
          onProgress: (progress) => onStatus({ state: "downloading-runner", ...progress }),
        });
      }
      downloading = false;
      // The note must not vouch for this folder while it is being filled again.
      const others = builds.filter((build) => build.folder !== folder);
      if (others.length < builds.length) await writeNote({ builds: others, failed });
      await rm(root, { recursive: true, force: true });
      await mkdir(root, { recursive: true });
      for (const { archive } of pieces) {
        signal?.throwIfAborted();
        await unpack(archive, root);
      }
      const server = await findServer(root);
      if (!server) throw new Error("The runner was downloaded but its program file is missing.");
      await writeNote({ builds: [{ name: asset.name, folder }, ...others], failed });
      for (const file of saved) await rm(file, { force: true }).catch(() => {});
      return { server, name: asset.name };
    } catch (error) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
      // What was downloaded before a lost connection or a change of mind is used next time; otherwise it only takes up space.
      if (error.disk || !(downloading || signal?.aborted)) {
        for (const file of saved) await rm(file, { force: true }).catch(() => {});
      }
      if (!have || signal?.aborted) throw error;
      const problem = error instanceof DownloadError ? error.message : downloading ? "Check the internet connection." : "The files could not be unpacked; the disk may be full.";
      gaveUp = { name: asset.name, problem };
      return { ...have, problem };
    }
  }

  /**
   * Settles on the build that has just loaded a model: notes the ones in
   * `skip`, which could not, and with `clear` removes everything else, older
   * builds and downloads that were never finished.
   */
  async function settle({ server, name, skip, clear }) {
    const { builds, failed } = await readNote();
    const kept = clear ? builds.filter((build) => build.name === name) : builds;
    // First the note, then the files: it never names a build that is half gone.
    if (skip.length || kept.length < builds.length) await writeNote({ builds: kept, failed: [...new Set([...failed, ...skip])] });
    if (!clear) return;
    const keep = [path.relative(dir, server).split(path.sep)[0], path.basename(variantFile), path.basename(pidFile)];
    for (const entry of await readdir(dir)) {
      if (!keep.includes(entry)) await rm(path.join(dir, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }

  /** Whether this build reaches the computer's own graphics card; null when there is none, or it cannot tell. */
  async function reachesCard(server, signal) {
    if (hardware.gpu?.vendor !== "nvidia") return null;
    const devices = await devicesOf(server, signal);
    return devices && devices.some((name) => /nvidia/i.test(name) || name.includes(hardware.gpu.name));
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
        error.exited = true;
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
    const proc = spawnImpl(server, args, { cwd: path.dirname(server), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LLAMA_API_KEY: apiKey } });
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

  /**
   * Makes sure the given model is loaded and answering. The "ready" status
   * carries `card`, whether the computer's own graphics card is in reach
   * (null when there is none or it is not known), and `note`, why not.
   */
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
    let loadError = null; // why the build before could not load the model
    let whole = onCard; // the whole model on the card, as long as that works
    for (;;) {
      let server, name, problem;
      try {
        ({ server, name, problem } = await inTurn(() => ensure({ signal, skip })));
      } catch (error) {
        if (mine !== turn) throw new Error(STOPPED);
        // With no other build to be had, what went wrong with the model says more than the missing build.
        throw signal.aborted || error.disk ? error : loadError || error;
      }
      if (mine !== turn) throw new Error(STOPPED);
      onStatus({ state: "loading" });
      let card = null;
      try {
        card = await reachesCard(server, signal);
        if (mine !== turn) throw new Error(STOPPED);
        const info = await launch(server, { modelPath, contextTokens, onCard: whole && card !== false }, signal, mine);
        if (mine !== turn) throw new Error(STOPPED);
        onStatus({ state: "ready", card, note: card === false ? cardNote(hardware, { problem }) : null });
        // A build is only noted as not working here now that another one has loaded the same model.
        // One that could not be put in place may be half downloaded: that is continued next time.
        await inTurn(() => settle({ server, name, skip, clear: !problem })).catch(() => {});
        if (mine !== turn) throw new Error(STOPPED);
        return info;
      } catch (error) {
        if (mine !== turn) throw new Error(STOPPED);
        await halt();
        signal?.throwIfAborted();
        // Another program may be using most of the card's memory: then the model is shared between card and main memory.
        if (error.exited && card === true && whole) {
          whole = false;
          continue;
        }
        // A graphics build can stop at once on a computer without the right
        // drivers: fall back to the next build. Anything else (too slow, too
        // little memory) is not the build's fault.
        if (!error.wrongBuild) throw error;
        skip.push(name);
        loadError = error;
        whole = onCard;
        if (!assetsFor(hardware).some((asset) => !skip.includes(asset.name))) throw error;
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
