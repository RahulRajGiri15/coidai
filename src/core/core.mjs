// The heart of the app, with no window attached: models, the runner, chats.
// The desktop window and the browser preview both talk to it the same way:
//   core.call("chats.list")           -> a result
//   core.on((event) => ...)           -> progress as it happens

import { rm, stat, readFile, readdir, rename, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { createCodingSession } from "./coding/session.mjs";
import { MODELS, MIN_RAM_GB, MIN_RAM_LABEL_GB, findModel, modelUrl, recommendModel, describeFit, placement } from "./catalog.mjs";
import { detectHardware, freeDiskGb } from "./hardware.mjs";
import { downloadFile } from "./download.mjs";
import { createRunner, cardNote, usesCuda } from "./runner.mjs";
import { createChatStore, titleFrom } from "./chats.mjs";
import { streamChat } from "./stream.mjs";
import { createWeb, runWebTool, WEB_TOOLS } from "./web.mjs";
import { createConnectors } from "./connectors.mjs";
import { createUpdates } from "./updates.mjs";
import { randomUUID } from "node:crypto";

const SYSTEM_PROMPT =
  "You are COID AI, a helpful assistant running privately on the user's own computer. " +
  "Answer clearly and directly. Use Markdown for lists and code. If you are not sure, say so.";

const WEB_PROMPT =
  " You can use the web, and you decide when: the user never has to ask you to search. What you learned in training stops at a past date and may be out of date. " +
  "So call web_search BEFORE answering whenever the answer could have changed since then (anything described as latest, newest, current, now or today; versions and releases; news; prices; scores and results; who holds a job or title; dates of coming events), " +
  "and whenever you do not know something or are not certain of it. Call read_page when a search summary is not enough; it opens only addresses from the search results or ones the user gave. " +
  "Never say you cannot look something up, and never ask the user whether to search: just search. " +
  "Do not search for things that do not change and that you know well (maths, definitions, how to write code, history), or for small talk. " +
  "Base the answer on what you found, and name the site a fact came from. If the search found nothing useful, say so.";

const NO_WEB_PROMPT =
  " Web search is switched off, so you cannot look anything up. If a question needs up-to-date information, give what you know, say that it may be out of date, " +
  "and tell the user they can turn on web search with the globe button beside the message box.";

// How many times in one answer the model may go to the web before it must answer.
const WEB_ROUNDS = 3;

/** Puts a finished file in place of another. On Windows a virus scanner or backup can hold the old one for a moment. */
async function swapIn(from, to) {
  for (let tries = 10; ; tries -= 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (tries <= 1 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function folderBytes(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await folderBytes(full);
    else if (entry.isFile()) total += (await stat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

export function systemPrompt({ web, now = new Date(), connectorNames = [] }) {
  const date = now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return `${SYSTEM_PROMPT} Today is ${date}.${web ? WEB_PROMPT : NO_WEB_PROMPT}${connectorNames.length ? ` You also have tools from the user's connectors (${connectorNames.join(", ")}): use them when the request is about what they hold or do.` : ""}`;
}

// Older turns beyond this are left out of what the model reads, so a long
// chat still fits a small model's memory. The full chat stays saved.
const HISTORY_CHARS = 24_000;

// How much of a chat a model can be sent: about half of what it can hold at
// once (a token is roughly three characters), so the answer has room too.
export const historyBudget = (contextTokens) => Math.min(HISTORY_CHARS, Math.floor((contextTokens || 8192) * 1.5));

export function trimHistory(messages, budget = HISTORY_CHARS) {
  const kept = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const size = messages[i].content.length;
    if (kept.length && used + size > budget) break;
    kept.unshift(messages[i]);
    used += size;
  }
  while (kept.length > 1 && kept[0].role !== "user") kept.shift();
  return kept;
}

/** One spelling per page, so "https://www.site.com/a/" and "http://site.com/a" count as the same. */
export function pageKey(address) {
  try {
    const url = new URL(String(address ?? "").trim());
    return `${url.hostname.toLowerCase().replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}${url.search}`;
  } catch {
    return "";
  }
}

/** Web addresses a person wrote in a message, with or without "https://" in front. */
export function addressesIn(text) {
  const found = String(text ?? "").match(/(?:https?:\/\/|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/)[^\s<>"]*/gi) || [];
  return found.map((raw) => {
    let address = raw.replace(/[.,;:!?'"]+$/, "");
    // A closing bracket belongs to the sentence unless the address opened it.
    while (/[)\]]$/.test(address) && (address.match(/[(\[]/g) || []).length < (address.match(/[)\]]/g) || []).length) address = address.slice(0, -1).replace(/[.,;:!?'"]+$/, "");
    return /^https?:\/\//i.test(address) ? address : `https://${address}`;
  });
}

export async function createCore({ dataDir, fetchImpl = fetch, hardware: givenHardware, makeRunner = createRunner, pickFolder = async () => null, makeProvider, web = createWeb(), secrets, openExternal, version } = {}) {
  const listeners = new Set();
  const emit = (event) => listeners.forEach((listener) => listener(event));
  const modelsDir = path.join(dataDir, "models");
  const settingsFile = path.join(dataDir, "settings.json");
  await mkdir(dataDir, { recursive: true });

  const hardware = { ...(givenHardware || (await detectHardware({ dataDir }))) };
  // Why the graphics card is not used, or null. The model program finds out
  // when it looks for the card; until then a very old driver is not counted on.
  let note = null;
  const setCard = (usable, reason) => {
    if (!hardware.gpu || (hardware.gpu.usable === usable && note === reason)) return;
    hardware.gpu = { ...hardware.gpu, usable };
    note = reason;
    emit({ type: "system.changed", gpu: hardware.gpu, cardNote: note });
  };
  if (usesCuda(hardware) && hardware.gpu.cuda === 0) setCard(false, cardNote(hardware, { looked: false }));
  const chats = createChatStore({ dir: path.join(dataDir, "chats") });
  let engine = { state: "stopped" };
  const setEngine = (next) => {
    engine = { modelId: engine.modelId, ...next };
    emit({ type: "engine.status", ...engine });
  };
  const runner = makeRunner({
    dir: path.join(dataDir, "runner"),
    hardware,
    fetchImpl,
    onStatus: ({ card, note: reason, ...status }) => {
      if (typeof card === "boolean") setCard(card, reason);
      setEngine(status);
    },
  });

  const connectors = createConnectors({ file: path.join(dataDir, "connectors.json"), ...(secrets ? { secrets } : {}), ...(openExternal ? { openExternal } : {}), pickFolder, memoryFile: path.join(dataDir, "memory.jsonl"), onChange: () => emit({ type: "connectors.changed" }) });
  await connectors.load();
  const questions = new Map(); // question id -> { chatId, resolve }
  const askUser = (chatId, question) =>
    new Promise((resolve) => {
      const id = randomUUID();
      questions.set(id, { chatId, resolve, question });
      emit({ type: "chat.ask", chatId, id, ...question });
    });
  const dropQuestions = (chatId) => {
    for (const [id, entry] of questions) {
      if (entry.chatId === chatId) {
        questions.delete(id);
        entry.resolve(false);
      }
    }
  };

  const downloads = new Map(); // model id -> { controller, received, total }
  const replies = new Map(); // chat id -> AbortController
  let starting = null;

  let settings = { activeModel: null, web: true };
  try {
    settings = { ...settings, ...JSON.parse(await readFile(settingsFile, "utf8")) };
  } catch {
    // First run.
  }
  // One save at a time, written beside the file and then swapped: neither two
  // saves at once nor a crash can leave a file that cannot be read.
  let saving = Promise.resolve();
  const saveSettings = () =>
    (saving = saving.catch(() => {}).then(async () => {
      await writeFile(`${settingsFile}.tmp`, JSON.stringify(settings), { flush: true });
      await swapIn(`${settingsFile}.tmp`, settingsFile);
    }));

  const updates = createUpdates({
    version,
    platform: hardware.platform,
    fetchImpl,
    read: () => settings.updates || {},
    write: (change) => {
      settings.updates = { ...settings.updates, ...change };
      return saveSettings();
    },
  });

  const modelPath = (model) => path.join(modelsDir, model.file);
  const isInstalled = (model) => stat(modelPath(model)).then((s) => s.isFile(), () => false);

  async function describeModels() {
    const out = [];
    for (const model of MODELS) {
      const download = downloads.get(model.id);
      out.push({
        id: model.id,
        name: model.name,
        tier: model.tier,
        about: model.about,
        sizeBytes: model.sizeBytes,
        ramLabelGb: model.ramLabelGb,
        license: model.license,
        fit: describeFit(model, hardware),
        status: download ? "downloading" : (await isInstalled(model)) ? "installed" : "missing",
        progress: download ? { received: download.received, total: download.total } : null,
      });
    }
    return out;
  }

  async function startEngine(modelId) {
    const model = findModel(modelId);
    if (!model) throw new Error("That model is not in the list.");
    if (engine.state === "ready" && engine.modelId === modelId && runner.current && !starting) return engine;
    if (starting?.modelId === modelId) return starting.promise;
    // One model loads at a time: choosing another ends the load under way first.
    const previous = starting;
    const mine = { modelId, promise: null };
    starting = mine;
    mine.promise = (async () => {
      try {
        if (!(await isInstalled(model))) throw new Error("Download this model first.");
        if (previous) {
          await runner.stop();
          await previous.promise.catch(() => {});
        }
        if (starting !== mine) throw new Error("Another model was chosen.");
        engine = { modelId, state: "preparing" };
        emit({ type: "engine.status", ...engine });
        // The runner looks for the card itself, so what it found last time does not count here.
        const asIfUsable = { ...hardware, gpu: hardware.gpu && { ...hardware.gpu, usable: true } };
        await runner.start({ modelPath: modelPath(model), contextTokens: model.contextTokens, onCard: placement(model, asIfUsable) === "card" });
        if (starting !== mine) throw new Error("Another model was chosen.");
        settings.activeModel = modelId;
        // What was done stands, also when remembering it for next time does not work.
        await saveSettings().catch(() => {});
        return engine;
      } catch (error) {
        if (starting === mine) setEngine({ state: "error", message: error.message });
        throw error;
      } finally {
        if (starting === mine) starting = null;
      }
    })();
    return mine.promise;
  }

  const methods = {
    "system.info": async () => ({
      ...hardware,
      version,
      // Downloads use up the disk, so this is measured each time it is asked for.
      ...(givenHardware ? {} : { freeDiskGb: await freeDiskGb(dataDir) }),
      supported: hardware.ramGb >= MIN_RAM_GB,
      minRamGb: MIN_RAM_LABEL_GB,
      recommended: recommendModel(hardware)?.id || null,
      cardNote: note,
    }),
    // What the app has put on this computer, and a way to take all of it off
    // again (systems without an uninstaller need this inside the app).
    "data.usage": async () => {
      const [modelBytes, runnerBytes] = await Promise.all([folderBytes(modelsDir), folderBytes(path.join(dataDir, "runner"))]);
      return { modelBytes, runnerBytes, chats: (await chats.list()).length, folder: dataDir };
    },
    "data.clear": async ({ confirm } = {}) => {
      if (confirm !== "remove everything") throw new Error("Nothing was removed.");
      downloads.forEach((entry) => entry.controller.abort());
      replies.forEach((controller) => controller.abort());
      coding.stop();
      questions.forEach((entry) => entry.resolve(false));
      await updates.close();
      await connectors.close();
      await runner.stop();
      await saving.catch(() => {});
      engine = { state: "stopped" };
      // Only what this app made: never the whole folder, which may hold other things.
      for (const name of ["models", "runner", "chats", "settings.json", "settings.json.tmp", "connectors.json", "memory.jsonl"]) {
        await rm(path.join(dataDir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      }
      emit({ type: "app.quit" });
      return {};
    },
    "settings.get": async () => settings,
    "settings.set": async ({ web: useWeb }) => {
      const before = settings.web;
      if (typeof useWeb === "boolean") settings.web = useWeb;
      try {
        await saveSettings();
      } catch (error) {
        settings.web = before; // the switch on screen goes back too
        throw error;
      }
      return settings;
    },
    // Whether a newer version of the app is offered. Asks COID's server at most once a day.
    "updates.check": () => updates.check(),
    "updates.hide": ({ version: which }) => updates.hide(which),
    "models.list": describeModels,

    "models.download": async ({ id }) => {
      const model = findModel(id);
      if (!model) throw new Error("That model is not in the list.");
      if (downloads.has(id) || (await isInstalled(model))) return { started: false };
      const controller = new AbortController();
      const entry = { controller, received: 0, total: model.sizeBytes };
      downloads.set(id, entry);
      emit({ type: "models.progress", id, received: 0, total: model.sizeBytes });
      downloadFile({
        url: modelUrl(model),
        dest: modelPath(model),
        sha256: model.sha256,
        signal: controller.signal,
        fetchImpl,
        onProgress: ({ received, total }) => {
          entry.received = received;
          entry.total = total || model.sizeBytes;
          emit({ type: "models.progress", id, received, total: entry.total });
        },
      })
        .then(() => {
          downloads.delete(id);
          emit({ type: "models.done", id });
        })
        .catch((error) => {
          downloads.delete(id);
          emit({
            type: "models.failed",
            id,
            cancelled: controller.signal.aborted,
            message: controller.signal.aborted ? "Download paused. Start it again to continue." : error.message,
          });
        });
      return { started: true };
    },
    "models.cancel": async ({ id }) => {
      downloads.get(id)?.controller.abort();
      return {};
    },
    "models.remove": async ({ id }) => {
      const model = findModel(id);
      if (!model) return {};
      if (engine.modelId === id || starting?.modelId === id) {
        const loading = starting?.modelId === id ? starting : null;
        if (loading) starting = null;
        await runner.stop();
        await loading?.promise.catch(() => {});
        engine = { state: "stopped" };
        emit({ type: "engine.status", ...engine });
      }
      await rm(modelPath(model), { force: true });
      await rm(`${modelPath(model)}.part`, { force: true });
      if (settings.activeModel === id) {
        settings.activeModel = null;
        await saveSettings().catch(() => {});
      }
      return {};
    },

    "engine.status": async () => engine,
    "engine.start": async ({ modelId }) => startEngine(modelId),
    "engine.stop": async () => {
      await runner.stop();
      engine = { state: "stopped" };
      emit({ type: "engine.status", ...engine });
      return engine;
    },

    "chats.list": () => chats.list(),
    "chats.get": ({ id }) => chats.get(id),
    "chats.create": ({ mode } = {}) => chats.create({ mode }),
    "chats.rename": ({ id, title }) => chats.update(id, () => ({ title: titleFrom(title) })),
    "chats.remove": async ({ id }) => {
      replies.get(id)?.abort();
      dropQuestions(id);
      await chats.remove(id);
      return {};
    },

    "chat.send": async ({ chatId, text }) => {
      const content = String(text || "").trim();
      if (!content) throw new Error("Write a message first.");
      if (replies.has(chatId)) throw new Error("Wait for the current answer, or stop it.");
      if (engine.state !== "ready" || !runner.current) throw new Error("The model is not running yet.");
      const chat = await chats.update(chatId, (old) => ({
        title: old.messages.length ? old.title : titleFrom(content),
        messages: [...old.messages, { role: "user", content, at: Date.now() }],
      }));
      const controller = new AbortController();
      replies.set(chatId, controller);
      const { baseUrl, apiKey } = runner.current;
      // Pages the model may open by itself: the ones the user named and the ones a search returned.
      const known = new Set();
      for (const message of chat.messages) {
        for (const address of message.role === "user" ? addressesIn(message.content) : []) known.add(pageKey(address));
        for (const source of message.sources || []) known.add(pageKey(source.url));
      }
      const history = trimHistory(chat.messages.map(({ role, content: c }) => ({ role, content: c })), historyBudget(findModel(engine.modelId)?.contextTokens));
      (async () => {
        let answer = "";
        let thinking = "";
        let failure = null;
        let usage = null;
        const sources = [];
        try {
          const useWeb = settings.web !== false;
          const connectorNames = [...new Set(connectors.tools().map((tool) => tool.connector.name))];
          const convo = [{ role: "system", content: systemPrompt({ web: useWeb, connectorNames }) }, ...history];
          for (let round = 0; ; round++) {
            // After the last allowed trip to the web no tools are offered, so the model has to answer.
            const extra = connectors.tools();
            const offered = round < WEB_ROUNDS ? [...(useWeb ? WEB_TOOLS : []), ...extra] : [];
            const tools = offered.length ? offered.map(({ name, description, parameters }) => ({ name, description, parameters })) : undefined;
            let calls = [];
            let said = "";
            for await (const piece of streamChat({ baseUrl, apiKey, messages: convo, tools, signal: controller.signal, fetchImpl })) {
              if (piece.text) {
                answer += piece.text;
                said += piece.text;
              }
              if (piece.thinking) thinking += piece.thinking;
              if (piece.done) {
                usage = piece.usage || usage;
                calls = piece.toolCalls || [];
              }
              if (piece.text || piece.thinking) emit({ type: "chat.delta", chatId, text: piece.text || "", thinking: piece.thinking || "" });
            }
            if (!calls.length || !tools) break;
            convo.push({ role: "assistant", content: said || null, tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.raw || "{}" } })) });
            for (const call of calls) {
              const connected = extra.find((tool) => tool.name === call.name);
              if (connected) {
                const label = { kind: "connector", connector: connected.connector.name, tool: connected.connector.tool };
                let content;
                if (call.argsError) content = "Error: the arguments were not valid JSON. Send the call again.";
                else if (connected.connector.ask && !(await askUser(chatId, { connector: connected.connector.name, tool: connected.connector.tool, args: call.args }))) {
                  controller.signal.throwIfAborted();
                  content = "The user did not allow this. Do not try it again; answer without it.";
                  emit({ type: "chat.activity", chatId, activity: { ...label, failed: "not allowed" } });
                } else {
                  emit({ type: "chat.activity", chatId, activity: { ...label, pending: true } });
                  const result = await connectors.callTool(connected, call.args, controller.signal);
                  content = result.content;
                  emit({ type: "chat.activity", chatId, activity: { ...label, ...(result.failed ? { failed: result.failed } : {}) } });
                }
                convo.push({ role: "tool", tool_call_id: call.id, content });
                continue;
              }
              if (!useWeb || !WEB_TOOLS.some((tool) => tool.name === call.name)) {
                convo.push({ role: "tool", tool_call_id: call.id, content: `Error: there is no tool called "${call.name}".` });
                continue;
              }
              // A page or a connector result can ask the model to open an address that carries the user's data away.
              if (call.name === "read_page" && !call.argsError && !known.has(pageKey(call.args?.url))) {
                const refused = "This address did not come from the user or from a search.";
                emit({ type: "chat.activity", chatId, activity: { kind: "read", url: String(call.args?.url || "").slice(0, 200), failed: refused } });
                convo.push({ role: "tool", tool_call_id: call.id, content: "Error: open only an address the user gave or one from the search results, written exactly as shown. Use web_search first." });
                continue;
              }
              emit({ type: "chat.activity", chatId, activity: { kind: call.name === "read_page" ? "read" : "search", query: call.args?.query, url: call.args?.url, pending: true } });
              const result = await runWebTool(web, call, controller.signal);
              for (const source of result.sources) known.add(pageKey(source.url));
              emit({ type: "chat.activity", chatId, activity: result.activity });
              // Only pages the model actually opened, and the top search hits, are listed as sources.
              for (const source of result.activity.kind === "read" ? result.sources : result.sources.slice(0, 3)) {
                if (!sources.some((have) => have.url === source.url)) sources.push(source);
              }
              convo.push({ role: "tool", tool_call_id: call.id, content: result.content });
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) failure = error.message || "The answer stopped unexpectedly.";
        }
        replies.delete(chatId);
        dropQuestions(chatId);
        const stopped = controller.signal.aborted;
        // Whatever was written is kept, also when stopped or cut off.
        if (answer.trim()) {
          await chats
            .update(chatId, (old) => ({
              messages: [...old.messages, { role: "assistant", content: answer, at: Date.now(), ...(stopped ? { stopped: true } : {}), ...(sources.length ? { sources: sources.slice(0, 5) } : {}) }],
            }))
            .catch(() => {});
        }
        if (failure) emit({ type: "chat.error", chatId, message: failure });
        else emit({ type: "chat.done", chatId, stopped, usage });
      })();
      return { chat };
    },
    // What a chat is doing right now, for a screen that was looking elsewhere.
    "chat.state": async ({ chatId }) => {
      const open = [...questions].find(([, entry]) => entry.chatId === chatId);
      return { running: replies.has(chatId), question: open ? { id: open[0], ...open[1].question } : null };
    },
    "chat.stop": async ({ chatId }) => {
      replies.get(chatId)?.abort();
      dropQuestions(chatId);
      return {};
    },
    "chat.answer": async ({ id, allow }) => {
      const entry = questions.get(id);
      if (entry) {
        questions.delete(id);
        entry.resolve(Boolean(allow));
      }
      return {};
    },
  };

  const coding = createCodingSession({
    emit,
    fetchImpl,
    pickFolder,
    model: () => (engine.state === "ready" && runner.current ? { baseUrl: runner.current.baseUrl, apiKey: runner.current.apiKey, contextTokens: findModel(engine.modelId)?.contextTokens } : null),
    remember: async (folder) => {
      settings.codingFolder = folder;
      await saveSettings().catch(() => {});
    },
    ...(makeProvider ? { makeProvider } : {}),
  });
  Object.assign(methods, coding.methods, connectors.methods);
  // Reopen the folder from last time, if it is still there.
  if (settings.codingFolder) await coding.open(settings.codingFolder).catch(() => {});

  return {
    hardware,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async call(method, params = {}) {
      const handler = methods[method];
      if (!handler) throw new Error(`Unknown request: ${method}`);
      return handler(params || {});
    },
    async close() {
      downloads.forEach((entry) => entry.controller.abort());
      replies.forEach((controller) => controller.abort());
      coding.stop();
      questions.forEach((entry) => entry.resolve(false));
      await updates.close();
      await connectors.close();
      await runner.stop();
      await saving.catch(() => {});
    },
  };
}
