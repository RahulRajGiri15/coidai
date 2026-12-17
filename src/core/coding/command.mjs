// Runs one command for coding mode, inside the project folder.
//
// The user allows each command first (the caller asks). A command gets no
// keyboard input, a time limit, and is stopped together with everything it
// started. Only the end of long output is kept: that is where errors are.

import { spawn } from "node:child_process";

export const COMMAND_TIMEOUT_MS = 180_000;
const OUTPUT_CHARS = 3500;

function stopTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

/** @returns {{ code: number|null, output: string, timedOut: boolean }} */
export function runCommand({ command, cwd, signal, timeoutMs = COMMAND_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32", // its own group, so the whole tree can be stopped
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "true", FORCE_COLOR: "0", NO_COLOR: "1", npm_config_yes: "true" },
    });
    let output = "";
    let dropped = false;
    const take = (chunk) => {
      output += chunk.toString("utf8");
      if (output.length > OUTPUT_CHARS * 4) {
        output = output.slice(-OUTPUT_CHARS * 2);
        dropped = true;
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopTree(child);
    }, timeoutMs);
    const onAbort = () => stopTree(child);
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return reject(signal.reason || new Error("Stopped."));
      // Colour codes and progress bars are noise to a model.
      let text = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[^\n]*\r(?!\n)/g, "").trim();
      if (text.length > OUTPUT_CHARS) {
        text = text.slice(-OUTPUT_CHARS);
        dropped = true;
      }
      resolve({ code, output: `${dropped ? "(earlier output left out)\n" : ""}${text}`, timedOut });
    };
    child.on("error", (error) => {
      output += `\n${error.message}`;
      finish(null);
    });
    child.on("close", finish);
  });
}
