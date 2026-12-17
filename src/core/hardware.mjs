// What kind of computer this is: memory, graphics card, free disk space.

import os from "node:os";
import { statfs } from "node:fs/promises";
import { execFile } from "node:child_process";

const GB = 1024 ** 3;

function run(command, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : String(stdout));
    });
  });
}

export function parseNvidiaSmi(text) {
  const line = String(text || "").split(/\r?\n/).find((l) => l.trim());
  if (!line) return null;
  const [name, memory] = line.split(",").map((part) => part.trim());
  const mb = Number(memory);
  if (!name || !Number.isFinite(mb) || mb <= 0) return null;
  return { name, vendor: "nvidia", vramGb: Math.round((mb / 1024) * 10) / 10 };
}

async function detectGpu() {
  if (process.platform === "darwin" && process.arch === "arm64") {
    // Apple chips share one pool of memory between the system and graphics.
    return { name: "Apple GPU", vramGb: Math.round(os.totalmem() / GB), shared: true };
  }
  const out = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  return parseNvidiaSmi(out);
}

/** Free space, in GB, on the disk that holds this folder; null when it cannot be read. */
export async function freeDiskGb(dir) {
  try {
    const stats = await statfs(dir || os.homedir());
    return Math.round((Number(stats.bavail) * Number(stats.bsize)) / GB);
  } catch {
    return null;
  }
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
