// Saved conversations: one small JSON file each, in the app's data folder.

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const SAFE_ID = /^[a-f0-9-]{36}$/;

export function titleFrom(text) {
  const line = String(text || "").replace(/\s+/g, " ").trim();
  if (!line) return "New chat";
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
}

export function createChatStore({ dir }) {
  const fileOf = (id) => {
    if (!SAFE_ID.test(id)) throw new Error("That chat does not exist.");
    return path.join(dir, `${id}.json`);
  };

  async function save(chat) {
    await mkdir(dir, { recursive: true });
    const file = fileOf(chat.id);
    // Write beside the file, then swap, so a crash never leaves half a chat.
    await writeFile(`${file}.tmp`, JSON.stringify(chat));
    await rename(`${file}.tmp`, file);
    return chat;
  }

  async function get(id) {
    try {
      return JSON.parse(await readFile(fileOf(id), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async function list() {
    let names = [];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const chats = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const chat = JSON.parse(await readFile(path.join(dir, name), "utf8"));
        chats.push({ id: chat.id, title: chat.title, mode: chat.mode, updatedAt: chat.updatedAt });
      } catch {
        // A damaged file is skipped rather than breaking the whole list.
      }
    }
    return chats.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function create({ mode = "chat" } = {}) {
    const now = Date.now();
    return save({ id: randomUUID(), title: "New chat", mode, createdAt: now, updatedAt: now, messages: [] });
  }

  async function update(id, change) {
    const chat = await get(id);
    if (!chat) throw new Error("That chat does not exist.");
    const next = { ...chat, ...change(chat), id: chat.id, updatedAt: Date.now() };
    return save(next);
  }

  const remove = (id) => rm(fileOf(id), { force: true });

  return { list, get, create, update, remove };
}
