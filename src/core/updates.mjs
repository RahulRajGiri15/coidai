// Finds out whether a newer COID AI exists. When the app opens, and at most
// once a day, it reads one small file on COID's own server. Nothing about the
// user is sent, and nothing is downloaded or installed: the screen shows a
// line with a link to the download page.
//
// The file names the newest version offered for each system, and a system that
// is not offered yet is left out:
//   { "windows": "0.2.0" }

import { readLimited } from "./web.mjs";

export const LATEST_URL = "https://downloads.coidcompany.com/coid-ai/latest.json";
// Fixed here, never read from the file: a wrong file cannot send people elsewhere.
export const DOWNLOAD_PAGE = "https://coidai.coidcompany.com/desktop";

const DAY = 86_400_000;
const MAX_BYTES = 10_000;
const SYSTEMS = { win32: "windows", darwin: "mac", linux: "linux" };
// No connection was made, so nothing was asked and the day is not used up.
const NEVER_ASKED = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "ENETDOWN"]);

/** "0.2.0" as three numbers, or null for anything that is not a plain version. */
export function parseVersion(text) {
  const parts = typeof text === "string" ? /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text) : null;
  return parts ? parts.slice(1).map(Number) : null;
}

/** Whether `candidate` is a later version than `current`. Anything unreadable is not. */
export function isNewer(candidate, current) {
  const next = parseVersion(candidate);
  const now = parseVersion(current);
  if (!next || !now) return false;
  const at = next.findIndex((part, index) => part !== now[index]);
  return at !== -1 && next[at] > now[at];
}

/**
 * `read` gives what is remembered between starts, { askedAt, latest, hidden },
 * and `write` saves it. Without a `version` nothing is ever asked.
 */
export function createUpdates({ version = null, platform = process.platform, read, write, fetchImpl = fetch, now = Date.now, timeoutMs = 10_000 }) {
  const closing = new AbortController();
  let asking = null;

  const state = () => {
    const { latest, hidden } = read();
    return { page: DOWNLOAD_PAGE, newer: isNewer(latest, version) && latest !== hidden ? latest : null };
  };

  async function ask() {
    const before = read().askedAt;
    await write({ askedAt: now() });
    try {
      const response = await fetchImpl(LATEST_URL, {
        headers: { accept: "application/json" },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.any([closing.signal, AbortSignal.timeout(timeoutMs)]),
      });
      // Some editors put an invisible mark at the start of a file; JSON does not allow it.
      const latest = response.ok ? JSON.parse((await readLimited(response, MAX_BYTES)).replace(/^\uFEFF/, ""))?.[SYSTEMS[platform]] : null;
      if (parseVersion(latest) && !closing.signal.aborted) await write({ latest });
    } catch (error) {
      if (NEVER_ASKED.has(error?.cause?.code) && !closing.signal.aborted) await write({ askedAt: before });
    }
  }

  return {
    /** Asks if a day has passed, then says what the screen should show. Never fails. */
    async check() {
      // A clock that was set back must not stop the check for good.
      const due = !(Math.abs(now() - read().askedAt) < DAY);
      if (parseVersion(version) && !closing.signal.aborted && (due || asking)) {
        asking ||= ask().catch(() => {}).finally(() => (asking = null));
        await asking;
      }
      return state();
    },
    async hide(which) {
      if (parseVersion(which) && !closing.signal.aborted) await write({ hidden: which });
      return state();
    },
    async close() {
      closing.abort();
      await asking;
    },
  };
}
