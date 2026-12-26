// Downloads one large file safely: it can be stopped and picked up again,
// reports progress, and is only accepted when its checksum matches.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

export class DownloadError extends Error {}

/** A disk that cannot take the file. `disk` tells it apart from trouble with the server. */
export const diskError = (full) =>
  Object.assign(new DownloadError(full ? "There is not enough free space on this disk." : "The file could not be saved (the disk may be full or the folder protected)."), { disk: true });

/** How many bytes a file holds; 0 when it is not there. */
export async function sizeOf(file) {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

/**
 * Saves `url` to `dest`. A half-finished download is kept as `dest.part`
 * and continued on the next call. `onProgress({ received, total })` is
 * called at most a few times a second.
 */
export async function downloadFile({ retries = 4, signal, ...options }) {
  // A long download often loses its connection once: carry on from the saved
  // piece a few times before reporting a problem.
  for (let attempt = 0; ; attempt++) {
    try {
      return await downloadOnce({ signal, ...options });
    } catch (error) {
      const final = signal?.aborted || error instanceof DownloadError || attempt >= retries;
      if (final) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

async function downloadOnce({ url, dest, sha256, signal, onProgress = () => {}, fetchImpl = fetch }) {
  await mkdir(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let have = await sizeOf(part);

  let response = await fetchImpl(url, {
    signal,
    redirect: "follow",
    headers: have ? { range: `bytes=${have}-` } : {},
  });
  if (response.status === 416) {
    // The saved piece is not a valid start any more: begin again.
    await rm(part, { force: true });
    have = 0;
    response = await fetchImpl(url, { signal, redirect: "follow" });
  }
  if (!response.ok || !response.body) {
    throw new DownloadError(`The download server answered with an error (${response.status}).`);
  }
  // A server that ignores the range request sends the whole file again.
  if (have && response.status !== 206) have = 0;

  const length = Number(response.headers.get("content-length")) || 0;
  const total = length ? have + length : 0;
  let received = have;
  let lastReport = 0;
  const report = (force) => {
    const now = Date.now();
    if (!force && now - lastReport < 250) return;
    lastReport = now;
    onProgress({ received, total });
  };
  report(true);

  const out = createWriteStream(part, { flags: have ? "a" : "w" });
  let writeError = null;
  const failed = new Promise((_, reject) => out.once("error", (error) => reject((writeError = error))));
  failed.catch(() => {});
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (!out.write(chunk)) await Promise.race([new Promise((resolve) => out.once("drain", resolve)), failed]);
      if (writeError) throw writeError;
      report(false);
    }
  } catch (error) {
    if (error !== writeError) throw error;
    throw diskError(error.code === "ENOSPC");
  } finally {
    if (writeError) out.destroy();
    else await Promise.race([new Promise((resolve) => out.end(resolve)), failed.catch(() => {})]);
  }
  if (writeError) throw diskError(writeError.code === "ENOSPC");
  if (total && received !== total) {
    throw new Error("The download stopped before the file was complete. Try again to continue it.");
  }
  report(true);

  if (sha256) {
    const actual = await sha256File(part);
    if (actual !== sha256.toLowerCase()) {
      await rm(part, { force: true });
      throw new DownloadError("The downloaded file is damaged (its checksum does not match). Please download it again.");
    }
  }
  await rename(part, dest);
  return { bytes: received };
}
