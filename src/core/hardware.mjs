// What kind of computer this is: memory, graphics card, free disk space.

import os from "node:os";
import { statfs } from "node:fs/promises";
import { execFile } from "node:child_process";

const GB = 1024 ** 3;

/** Runs a program: what it printed, or whether it ended with an error of its own (not a missing program or a time-out). */
function run(command, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      resolve(error ? { text: null, refused: typeof error.code === "number" && !error.killed } : { text: String(stdout), refused: false });
    });
  });
}

/**
 * The newest family of NVIDIA's CUDA programs a card can run: 13, 12, or 0
 * when the driver is too old for both; null when the driver is unknown.
 * From NVIDIA's compatibility table: family 13 needs driver 580 and a card
 * from the Turing generation on (compute capability 7.5), family 12 needs
 * driver 528 on Windows. A newer driver also runs the older family.
 */
export function cudaFamily(driver, compute) {
  const major = Number.parseInt(driver, 10);
  if (!Number.isFinite(major)) return null;
  if (major < 528) return 0;
  return major >= 580 && Number(compute) >= 7.5 ? 13 : 12;
}

export function parseNvidiaSmi(text) {
  const line = String(text || "").split(/\r?\n/).find((l) => l.trim());
  if (!line) return null;
  const [name, memory, driver, compute] = line.split(",").map((part) => part.trim());
  const mb = Number(memory);
  if (!name || !Number.isFinite(mb) || mb <= 0) return null;
  return { name, vendor: "nvidia", vramGb: Math.round((mb / 1024) * 10) / 10, driver: driver || null, cuda: cudaFamily(driver, compute) };
}

/** What NVIDIA's own program says about the card, if there is one. */
export async function askNvidia(ask = run) {
  const answerTo = (fields) => ask("nvidia-smi", [`--query-gpu=${fields}`, "--format=csv,noheader,nounits"]);
  let answer = await answerTo("name,memory.total,driver_version,compute_cap");
  // Older drivers refuse the whole question when they do not know one field.
  if (answer.refused) answer = await answerTo("name,memory.total,driver_version");
  return parseNvidiaSmi(answer.text);
}

async function detectGpu() {
  if (process.platform === "darwin" && process.arch === "arm64") {
    // Apple chips share one pool of memory between the system and graphics.
    return { name: "Apple GPU", vramGb: Math.round(os.totalmem() / GB), shared: true };
  }
  return askNvidia();
}

/** Free space, in bytes, on the disk that holds this folder; null when it cannot be read. */
export async function freeBytes(dir) {
  try {
    const stats = await statfs(dir || os.homedir());
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export async function freeDiskGb(dir) {
  const free = await freeBytes(dir);
  return free === null ? null : Math.round(free / GB);
}

export async function detectHardware({ dataDir } = {}) {
  return {
    platform: process.platform,
    arch: process.arch,
    ramGb: Math.round((os.totalmem() / GB) * 10) / 10,
    cpu: os.cpus()[0]?.model?.trim() || "Unknown processor",
    cores: os.cpus().length,
    gpu: await detectGpu(),
    freeDiskGb: await freeDiskGb(dataDir),
  };
}
