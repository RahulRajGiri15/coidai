// A folder the coding assistant is allowed to work in.
//
// Everything here is confined to that one folder: a path that points outside
// it (with "..", an absolute path or a link) is refused. The first version of
// every file a run changes is kept, so the run can be undone.

import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export class WorkspaceError extends Error {}

// Folders that are never listed or searched: other people's code and build output.
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", ".next", ".venv", "venv", "__pycache__", ".cache", "target", ".data"]);
const MAX_FILE_BYTES = 400_000;
const MAX_ENTRIES = 2000;
export const READ_LINES = 220;

const normal = (p) => p.split(path.sep).join("/");
const looksBinary = (buffer) => buffer.subarray(0, 4000).includes(0);

/** Checks that a folder is a sensible place to work in, and returns its real path. */
export async function resolveFolder(dir) {
  if (!dir || typeof dir !== "string") throw new WorkspaceError("Choose a folder first.");
  let real;
  try {
    real = await realpath(path.resolve(dir));
    if (!(await stat(real)).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new WorkspaceError("That folder does not exist.");
  }
  const home = await realpath(os.homedir()).catch(() => os.homedir());
  const isRoot = path.parse(real).root === real;
  // A whole disk or the whole user folder is far more than one project.
  if (isRoot || real === home || real === path.dirname(home)) {
    throw new WorkspaceError("Choose a project folder, not a whole disk or your whole user folder.");
  }
  return real;
}

// Windows and macOS open ".GIT", ".git." and "GIT~1" as the same folder as ".git".
function isGitName(part) {
  const name = part.toLowerCase().replace(/:.*$/, "").replace(/[. ]+$/, "");
  return name === ".git" || /^git~\d+$/.test(name);
}

export async function openWorkspace(dir) {
  const root = await resolveFolder(dir);
  const originals = new Map(); // relative path -> the file's bytes before this run (null = did not exist)

  /** Turns a path the model gave into a full path inside the folder, or refuses. */
  async function locate(given) {
    const cleaned = String(given ?? "").trim().replace(/\\/g, "/").replace(/^\.?\/+/, "");
    if (!cleaned) throw new WorkspaceError("A file path is required.");
    if (path.isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) throw new WorkspaceError("Use a path inside the project folder, such as src/app.js.");
    const full = path.resolve(root, cleaned);
    const rel = path.relative(root, full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new WorkspaceError("That path is outside the project folder.");
    if (rel.split(path.sep).some(isGitName)) throw new WorkspaceError("The .git folder is off limits.");
    // A link inside the folder must not lead out of it: check the nearest part that exists.
    let probe = full;
    for (;;) {
      try {
        const real = await realpath(probe);
        if (real !== root && !real.startsWith(root + path.sep)) throw new WorkspaceError("That path leads outside the project folder.");
        if (path.relative(root, real).split(path.sep).some(isGitName)) throw new WorkspaceError("The .git folder is off limits.");
        break;
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
    return { full, rel: normal(rel) };
  }

  async function walk(visit) {
    let count = 0;
    const go = async (folder) => {
      let entries;
      try {
        entries = await readdir(folder, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (count >= MAX_ENTRIES) return;
        const full = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          count += 1;
          await visit({ path: normal(path.relative(root, full)), dir: true });
          await go(full);
        } else if (entry.isFile()) {
          count += 1;
          await visit({ path: normal(path.relative(root, full)), dir: false, full });
        }
      }
    };
    await go(root);
    return count >= MAX_ENTRIES;
  }

  /** Every folder and file, for the screen and for the model. */
  async function tree() {
    const entries = [];
    const truncated = await walk(({ path: p, dir }) => void entries.push({ path: p, dir }));
    return { entries, truncated };
  }

  async function readText(given) {
    const { full, rel } = await locate(given);
    let info;
    try {
      info = await lstat(full);
    } catch {
      throw new WorkspaceError(`There is no file at ${rel}. Use list_files to see what exists.`);
    }
    if (!info.isFile()) throw new WorkspaceError(`${rel} is a folder, not a file.`);
    if (info.size > MAX_FILE_BYTES) throw new WorkspaceError(`${rel} is too large to open (${Math.round(info.size / 1000)} KB).`);
    const buffer = await readFile(full);
    if (looksBinary(buffer)) throw new WorkspaceError(`${rel} is not a text file.`);
    return { rel, full, text: buffer.toString("utf8") };
  }

  async function remember(rel, full) {
    if (originals.has(rel)) return;
    try {
      originals.set(rel, await readFile(full));
    } catch {
      originals.set(rel, null);
    }
  }

  async function write(given, content) {
    const { full, rel } = await locate(given);
    if (typeof content !== "string") throw new WorkspaceError("The file content must be text.");
    if (content.length > MAX_FILE_BYTES) throw new WorkspaceError("That file is too large to write in one go.");
    if (await lstat(full).then((info) => info.isDirectory(), () => false)) throw new WorkspaceError(`${rel} is a folder, not a file. Choose a file name inside it.`);
    await remember(rel, full);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
    return { rel, created: originals.get(rel) === null };
  }

  async function edit(given, oldText, newText) {
    const { rel, full, text } = await readText(given);
    if (typeof oldText !== "string" || !oldText) throw new WorkspaceError("old_text is required.");
    const count = text.split(oldText).length - 1;
    if (count === 0) throw new WorkspaceError(`old_text was not found in ${rel}. Read the file again and copy the text exactly.`);
    if (count > 1) throw new WorkspaceError(`old_text appears ${count} times in ${rel}. Include more of the surrounding lines so it matches once.`);
    await remember(rel, full);
    await writeFile(full, text.replace(oldText, () => String(newText ?? "")), "utf8");
    return { rel };
  }

  async function remove(given) {
    const { full, rel } = await locate(given);
    let info;
    try {
      info = await lstat(full);
    } catch {
      throw new WorkspaceError(`There is no file at ${rel}.`);
    }
    if (!info.isFile()) throw new WorkspaceError("Only single files can be deleted.");
    await remember(rel, full);
    await rm(full);
    return { rel };
  }

  /** Lines that contain `needle`, across the folder's text files. */
  async function search(needle, limit = 40) {
    const wanted = String(needle ?? "").toLowerCase();
    if (wanted.length < 2) throw new WorkspaceError("Search for at least two characters.");
    const hits = [];
    await walk(async ({ path: p, dir, full }) => {
      if (dir || hits.length >= limit) return;
      try {
        if ((await stat(full)).size > MAX_FILE_BYTES) return;
        const buffer = await readFile(full);
        if (looksBinary(buffer)) return;
        buffer.toString("utf8").split(/\r?\n/).forEach((line, index) => {
          if (hits.length < limit && line.toLowerCase().includes(wanted)) hits.push({ path: p, line: index + 1, text: line.trim().slice(0, 160) });
        });
      } catch {
        // Unreadable file: skip it.
      }
    });
    return hits;
  }

  /** What this run has changed so far. */
  async function changes() {
    const out = [];
    for (const [rel, before] of originals) {
      let after = null;
      try {
        after = await readFile(path.join(root, rel));
      } catch {
        after = null;
      }
      if (before === after || (before && after && before.equals(after))) continue;
      out.push({ path: rel, kind: before === null ? "created" : after === null ? "deleted" : "changed" });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Puts every file back as it was before the run. */
  async function undo() {
    for (const [rel, before] of originals) {
      const full = path.join(root, rel);
      // One file that cannot be put back must not stop the others.
      try {
        if (before === null) await rm(full, { force: true });
        else {
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, before);
        }
      } catch {
        // Left as it is.
      }
    }
    originals.clear();
  }

  return { root, name: path.basename(root), locate, tree, readText, write, edit, remove, search, changes, undo, forget: () => originals.clear() };
}
