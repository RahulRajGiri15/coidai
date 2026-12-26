// A stand-in for the real core, for working on the screens without a model:
// downloads finish in seconds and answers are canned. Development only.

import { LIBRARY } from "../src/core/connectorLibrary.mjs";
import { MODELS, MIN_RAM_GB, MIN_RAM_LABEL_GB, recommendModel, describeFit } from "../src/core/catalog.mjs";
import { titleFrom } from "../src/core/chats.mjs";
import { cardNote } from "../src/core/runner.mjs";
import { DOWNLOAD_PAGE } from "../src/core/updates.mjs";

const HARDWARE = {
  laptop: { platform: "win32", arch: "x64", ramGb: 15.4, cpu: "AMD Ryzen 7 4800H", cores: 16, gpu: { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vendor: "nvidia", vramGb: 4, driver: "566.07", cuda: 12, usable: true }, freeDiskGb: 92 },
  // A card whose driver is too old for the model program.
  oldDriver: { platform: "win32", arch: "x64", ramGb: 15.9, cpu: "Intel Core i7-9750H", cores: 12, gpu: { name: "NVIDIA GeForce RTX 2070 with Max-Q Design", vendor: "nvidia", vramGb: 8, driver: "472.12", cuda: 0, usable: false }, freeDiskGb: 120 },
  small: { platform: "win32", arch: "x64", ramGb: 7.7, cpu: "Intel Core i5-1135G7", cores: 8, gpu: null, freeDiskGb: 41 },
  tiny: { platform: "win32", arch: "x64", ramGb: 3.9, cpu: "Intel Celeron N4020", cores: 2, gpu: null, freeDiskGb: 12 },
  old: { platform: "win32", arch: "x64", ramGb: 1.9, cpu: "Intel Atom x5-Z8350", cores: 4, gpu: null, freeDiskGb: 9 },
  big: { platform: "darwin", arch: "arm64", ramGb: 32, cpu: "Apple M3 Pro", cores: 12, gpu: { name: "Apple GPU", vramGb: 32, shared: true }, freeDiskGb: 310 },
};

const ANSWER = `Here is a short example in **JavaScript**.

1. Read the list.
2. Keep the even numbers.

\`\`\`js
const evens = numbers.filter((n) => n % 2 === 0);
console.log(evens);
\`\`\`

It runs on your own computer, so nothing leaves it. A longer line follows to show wrapping: averyveryverylongwordwithoutanyspacesatalltocheckthatitbreaksinsteadofoverflowingthebubble.`;

const TABLE = `Here is a simple plan for the morning.

| Time | Activity | Minutes | Equipment | Notes |
| --- | --- | --- | --- | --- |
| 09:00 | Warm-up and stretching | 15 | None | Go slowly and breathe |
| 09:15 | Interval running | 30 | Running shoes | Rest one minute between rounds |
| 09:45 | Strength exercises | 25 | Dumbbells | \`3 x 12\` repetitions |

Drink water between the parts.`;

const SOURCES = [
  { title: "Release notes for the newest version", url: "https://www.example.org/blog/release-notes" },
  { title: "A site with a very long name to check that the chip is cut short", url: "https://documentation.a-very-long-site-name-for-testing.example.com/guide" },
  { title: "Versions", url: "https://versions.example.net/" },
];

export function createMockCore() {
  const listeners = new Set();
  const emit = (event) => listeners.forEach((listener) => listener(event));
  let state;
  const timers = new Set();
  const later = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
    return t;
  };

  function codingState(name) {
    const none = { folder: null, tree: null, messages: [], running: false, steps: [], pending: [], changes: [] };
    if (!name.startsWith("code")) return none;
    const entries = [
      { path: "public", dir: true }, { path: "public/logo.png", dir: false },
      { path: "src", dir: true }, { path: "src/components", dir: true },
      { path: "src/components/a-component-with-a-very-long-file-name-indeed.jsx", dir: false },
      { path: "src/cart.js", dir: false }, { path: "src/discount.js", dir: false }, { path: "src/index.js", dir: false },
      ...Array.from({ length: 24 }, (_, i) => ({ path: `src/page-${i + 1}.js`, dir: false })),
      { path: "README.md", dir: false }, { path: "package.json", dir: false },
    ];
    const steps = [
      { type: "tool", ok: true, name: "list_files" },
      { type: "tool", ok: true, name: "read_file", path: "src/cart.js" },
      { type: "tool", ok: false, name: "edit_file", path: "src/cart.js", message: "old_text was not found in src/cart.js. Read the file again and copy the text exactly." },
      { type: "tool", ok: true, name: "edit_file", path: "src/cart.js", problem: null },
    ];
    return {
      ...none,
      folder: { path: "C:\\Users\\sam\\Projects\\tiny-shop", name: "tiny-shop" },
      tree: { entries, truncated: false },
      messages: name === "code-empty" ? [] : [
        { role: "user", text: "Add a 10% discount when the cart total is over 100." },
        { role: "assistant", text: "I updated `src/cart.js` so totals over 100 get **10% off**, and added a small helper for it.\n\n```js\nconst total = applyDiscount(sum);\n```", steps },
      ],
      changes: name === "code-empty" ? [] : [{ path: "src/cart.js", kind: "changed" }, { path: "src/components/a-component-with-a-very-long-file-name-indeed.jsx", kind: "changed" }],
      running: name === "code-run",
      steps: name === "code-run" ? steps.slice(0, 2) : [],
      pending: name === "code-ask" ? [{ id: "q0", kind: "delete", path: "src/old-cart.js" }, { id: "q1", kind: "command", command: "npm install --save-dev vitest @testing-library/dom and-a-long-package-name-to-check-wrapping", folder: "packages/shop" }] : [],
    };
  }

  function reset(name = "fresh", newer = null) {
    timers.forEach(clearTimeout);
    timers.clear();
    const ready = name === "ready" || name === "old-driver" || name === "engine-error" || name === "busy" || name.startsWith("code");
    state = {
      name,
      newer,
      hardware: HARDWARE[{ small: "small", tiny: "tiny", unsupported: "old", big: "big", "old-driver": "oldDriver" }[name] || "laptop"],
      installed: new Set(ready ? ["qwen3.5-9b", "qwen3.5-4b"] : []),
      downloads: new Map(),
      engine: name === "ready" || name === "old-driver" || name === "busy" || name.startsWith("code") ? { state: "ready", modelId: "qwen3.5-4b" } : name === "engine-error" ? { state: "error", modelId: "qwen3.5-4b", message: "The model took too long to load." } : { state: "stopped" },
      settings: { activeModel: ready ? "qwen3.5-4b" : null },
      chats: new Map(),
      replies: new Map(),
      seq: 0,
      coding: codingState(name),
      connectors: name === "connectors" || name === "ready" ? [
        { id: "c1", name: "Notes", kind: "command", command: "npx -y @example/notes-connector --folder C:\\Users\\sam\\Documents\\notes-with-a-long-path", ask: true, enabled: true, settingNames: ["NOTES_KEY"], state: "ready", error: null, signedIn: false, tools: [{ name: "list_notes", description: "List the user's saved notes.", on: true, used: true }, { name: "add_note", description: "Save a new note for the user.", on: true, used: true }, { name: "delete_note", description: "Delete one of the user's notes for good. This description is long on purpose, to check that a long line wraps inside its row.", on: false, used: false }] },
        { id: "c4", name: "Docs", kind: "url", url: "https://docs.example.com/mcp", ask: true, enabled: true, settingNames: [], signedIn: false, state: "signin", error: null, tools: [] },
        { id: "c5", name: "Tasks", kind: "url", url: "https://tasks.example.com/mcp", ask: true, enabled: true, settingNames: [], signedIn: true, state: "ready", error: null, tools: [{ name: "list_tasks", description: "List open tasks.", on: true, used: false }] },
        { id: "c2", name: "Team calendar", kind: "url", url: "https://calendar.example.com/mcp", ask: true, enabled: true, settingNames: [], state: "error", error: "The service refused the connection. It may need a key or sign-in.", tools: [] },
        { id: "c3", name: "Old tool", kind: "command", command: "old-tool serve", ask: false, enabled: false, settingNames: [], state: "off", error: null, tools: [] },
      ] : [],
    };
    if (ready) {
      const now = Date.now();
      const add = (title, messages, age) => {
        const id = `00000000-0000-4000-8000-${String(++state.seq).padStart(12, "0")}`;
        state.chats.set(id, { id, title, mode: "chat", createdAt: now - age, updatedAt: now - age, messages });
      };
      add("Filter even numbers in JavaScript", [
        { role: "user", content: "How do I keep only the even numbers in a list, in JavaScript?", at: now },
        { role: "assistant", content: ANSWER, at: now },
        { role: "user", content: "Thanks. And the odd ones?", at: now },
        { role: "assistant", content: "Flip the test: `numbers.filter((n) => n % 2 !== 0)`.", at: now, sources: SOURCES },
      ], 1000);
      add("A plan for the morning", [{ role: "user", content: "Make a table with a morning training plan.", at: now }, { role: "assistant", content: TABLE, at: now }], 2000);
      add("A very long chat title that should be cut off neatly in the list", [{ role: "user", content: "Hello", at: now }], 86_400_000);
      for (let i = 0; i < 14; i += 1) add(`Earlier chat ${i + 1}`, [{ role: "user", content: "Hi", at: now }], 86_400_000 * (i + 2));
    }
  }
  reset();

  const models = () =>
    MODELS.map((model) => {
      const download = state.downloads.get(model.id);
      return {
        id: model.id, name: model.name, tier: model.tier, about: model.about, sizeBytes: model.sizeBytes, ramLabelGb: model.ramLabelGb, license: model.license,
        fit: describeFit(model, state.hardware),
        status: download ? "downloading" : state.installed.has(model.id) ? "installed" : "missing",
        progress: download ? { received: download.received, total: model.sizeBytes } : null,
      };
    });

  const methods = {
    // Any scenario can also show that a version is ready: { name: "ready", newer: "0.2.0" }
    "mock.scenario": ({ name, newer }) => {
      reset(name, newer);
      emit({ type: "mock.reset" });
      return { name };
    },
    "system.info": () => ({ ...state.hardware, version: "0.1.0", supported: state.hardware.ramGb >= MIN_RAM_GB, minRamGb: MIN_RAM_LABEL_GB, recommended: recommendModel(state.hardware)?.id || null, cardNote: state.hardware.gpu?.usable === false ? cardNote(state.hardware) : null }),
    "data.usage": () => ({ modelBytes: MODELS.filter((m) => state.installed?.has?.(m.id)).reduce((sum, m) => sum + m.sizeBytes, 0) || 3_030_000_000, runnerBytes: 660_000_000, chats: 3, folder: "C:/Users/sam/AppData/Roaming/COID AI" }),
    "data.clear": ({ confirm } = {}) => {
      if (confirm !== "remove everything") throw new Error("Nothing was removed.");
      return {};
    },
    "settings.get": () => state.settings,
    "settings.set": ({ web }) => {
      if (typeof web === "boolean") state.settings.web = web;
      return state.settings;
    },
    "updates.check": () => ({ page: DOWNLOAD_PAGE, newer: state.newer }),
    "updates.hide": () => ({ page: DOWNLOAD_PAGE, newer: (state.newer = null) }),
    "models.list": models,
    "models.download": ({ id }) => {
      const model = MODELS.find((m) => m.id === id);
      if (!model || state.downloads.has(id)) return { started: false };
      const entry = { received: 0 };
      state.downloads.set(id, entry);
      const hold = state.name === "download-hold";
      const tick = () => {
        if (!state.downloads.has(id)) return;
        entry.received = Math.min(model.sizeBytes, entry.received + model.sizeBytes / (hold ? 400 : 40));
        if (state.name === "download-error" && entry.received > model.sizeBytes * 0.3) {
          state.downloads.delete(id);
          emit({ type: "models.failed", id, cancelled: false, message: "The download stopped before the file was complete. Try again to continue it." });
          return;
        }
        emit({ type: "models.progress", id, received: entry.received, total: model.sizeBytes });
        if (entry.received >= model.sizeBytes) {
          state.downloads.delete(id);
          state.installed.add(id);
          emit({ type: "models.done", id });
        } else later(tick, 150);
      };
      later(tick, 150);
      return { started: true };
    },
    "models.cancel": ({ id }) => {
      if (state.downloads.delete(id)) emit({ type: "models.failed", id, cancelled: true, message: "Download paused. Start it again to continue." });
      return {};
    },
    "models.remove": ({ id }) => {
      state.installed.delete(id);
      if (state.engine.modelId === id) {
        state.engine = { state: "stopped" };
        emit({ type: "engine.status", ...state.engine });
      }
      return {};
    },
    "engine.status": () => state.engine,
    "engine.start": ({ modelId }) => {
      if (!state.installed.has(modelId)) throw new Error("Download this model first.");
      const steps = [{ state: "preparing" }, { state: "downloading-runner", received: 12e6, total: 39e6 }, { state: "loading" }, { state: "ready" }];
      steps.forEach((step, i) =>
        later(() => {
          state.engine = { modelId, ...step };
          emit({ type: "engine.status", ...state.engine });
        }, i * 500)
      );
      state.settings.activeModel = modelId;
      return { state: "preparing", modelId };
    },
    "engine.stop": () => {
      state.engine = { state: "stopped" };
      emit({ type: "engine.status", ...state.engine });
      return state.engine;
    },
    "chats.list": () => [...state.chats.values()].map(({ id, title, mode, updatedAt }) => ({ id, title, mode, updatedAt })).sort((a, b) => b.updatedAt - a.updatedAt),
    "chats.get": ({ id }) => state.chats.get(id) || null,
    "chat.state": () => ({ running: false, question: null }),
    "chats.create": ({ mode = "chat" } = {}) => {
      const id = `00000000-0000-4000-8000-${String(++state.seq).padStart(12, "0")}`;
      const chat = { id, title: "New chat", mode, createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
      state.chats.set(id, chat);
      return chat;
    },
    "chats.rename": ({ id, title }) => Object.assign(state.chats.get(id), { title: titleFrom(title) }),
    "chats.remove": ({ id }) => {
      state.chats.delete(id);
      return {};
    },
    "chat.send": ({ chatId, text }) => {
      const chat = state.chats.get(chatId);
      if (!chat) throw new Error("That chat does not exist.");
      if (state.engine.state !== "ready") throw new Error("The model is not running yet.");
      if (!chat.messages.length) chat.title = titleFrom(text);
      chat.messages.push({ role: "user", content: text, at: Date.now() });
      chat.updatedAt = Date.now();
      const fail = /fail/i.test(text);
      const searches = state.settings.web !== false && /latest|today|news|search|price/i.test(text);
      const words = (fail ? "I started to answer, but then" : ANSWER).split(/(?<=\s)/);
      let i = 0;
      let answer = "";
      const finish = (stopped) => {
        state.replies.delete(chatId);
        if (answer.trim()) chat.messages.push({ role: "assistant", content: answer, at: Date.now(), ...(stopped ? { stopped: true } : {}), ...(searches ? { sources: SOURCES } : {}) });
        if (fail && !stopped) emit({ type: "chat.error", chatId, message: "The model stopped with an error." });
        else emit({ type: "chat.done", chatId, stopped });
      };
      const tick = () => {
        if (!state.replies.has(chatId)) return;
        if (i === 0) emit({ type: "chat.delta", chatId, text: "", thinking: "The user wants a short example. " });
        if (i >= words.length) return finish(false);
        answer += words[i];
        emit({ type: "chat.delta", chatId, text: words[i], thinking: "" });
        i += 1;
        later(tick, state.name === "busy" ? 400 : 25);
      };
      state.replies.set(chatId, { stop: () => finish(true) });
      // "note" pretends to use a connector, which asks first.
      if (/\bnote/i.test(text)) {
        const id = `a${++state.seq}`;
        state.asked = { [id]: (allow) => {
          emit({ type: "chat.activity", chatId, activity: { kind: "connector", connector: "Notes", tool: "add_note", ...(allow ? {} : { failed: "not allowed" }) } });
          later(tick, 300);
        } };
        emit({ type: "chat.ask", chatId, id, connector: "Notes", tool: "add_note", args: { text: "call the dentist on Monday, and a longer piece of text to check that it wraps inside the box" } });
        return { chat };
      }
      // A question about something recent goes to the (pretend) web first.
      if (searches) {
        const query = text.slice(0, 60);
        emit({ type: "chat.activity", chatId, activity: { kind: "search", query, pending: true } });
        later(() => emit({ type: "chat.activity", chatId, activity: { kind: "search", query, count: 5 } }), 600);
        later(() => emit({ type: "chat.activity", chatId, activity: { kind: "read", url: SOURCES[0].url, pending: true } }), 700);
        later(() => emit({ type: "chat.activity", chatId, activity: { kind: "read", url: "https://slow.example.org/page", failed: "slow.example.org took too long to answer." } }), 1200);
      }
      later(tick, searches ? 1500 : 300);
      return { chat };
    },
    "chat.stop": ({ chatId }) => {
      state.replies.get(chatId)?.stop();
      return {};
    },

    "connectors.list": () => state.connectors,
    "connectors.library": () => LIBRARY.map(({ id, name, about, group, signIn }) => ({ id, name, about, group, signIn, added: state.connectors.some((c) => c.name === name) })),
    "connectors.addFromLibrary": ({ id }) => {
      const entry = LIBRARY.find((e) => e.id === id);
      state.connectors = [...state.connectors, { id: `c${++state.seq}x`, library: entry.id, name: entry.name, kind: entry.kind, command: entry.kind === "command" ? "npx -y sample" : undefined, url: entry.url, ask: true, enabled: true, settingNames: [], signedIn: false, state: entry.signIn ? "waiting" : "ready", error: null, tools: entry.signIn ? [] : [{ name: "do_something", description: "A sample tool.", on: true, used: true }] }];
      return state.connectors;
    },
    "connectors.add": ({ name, kind, command, url, ask }) => {
      if (!String(name || "").trim()) throw new Error("Give the connector a name.");
      if (/fail/i.test(name)) throw new Error("Enter the command that starts the connector.");
      state.connectors = [...state.connectors, { id: `c${++state.seq}x`, name, kind, command, url, ask: ask !== false, enabled: true, settingNames: [], state: "ready", error: null, tools: [{ name: "do_something", description: "A sample tool.", on: true, used: true }] }];
      return state.connectors;
    },
    "connectors.addAny": ({ text, name }) => {
      const raw = String(text || "").trim();
      if (!raw) throw new Error("Paste the connector's address first.");
      if (/fail/i.test(raw)) throw new Error("Enter the connector's web address, starting with https://");
      const online = /^https?:/.test(raw);
      state.connectors = [...state.connectors, { id: `c${++state.seq}x`, name: name || (online ? "Company" : "Custom"), kind: online ? "url" : "command", url: online ? raw : undefined, command: online ? undefined : "npx -y sample", ask: true, enabled: true, settingNames: [], signedIn: false, state: online ? "waiting" : "ready", error: null, tools: online ? [] : [{ name: "do_something", description: "A sample tool.", on: true, used: true }] }];
      return state.connectors;
    },
    "connectors.import": ({ json }) => {
      let data;
      try { data = JSON.parse(json); } catch { throw new Error("That is not a setup this app can read. Paste the JSON block from the connector's instructions."); }
      const group = data.mcpServers || data;
      state.connectors = [...state.connectors, ...Object.keys(group).map((name) => ({ id: `c${++state.seq}x`, name, kind: "command", command: "npx -y sample", ask: true, enabled: true, settingNames: [], signedIn: false, state: "ready", error: null, tools: [{ name: "do_something", description: "A sample tool.", on: true, used: true }] }))];
      return state.connectors;
    },
    "connectors.signout": ({ id }) => (state.connectors = state.connectors.map((c) => (c.id !== id ? c : { ...c, signedIn: false, state: "signin", tools: [] }))),
    "connectors.update": ({ id, enabled, ask, tool, on }) => {
      state.connectors = state.connectors.map((c) => (c.id !== id ? c : { ...c, ...(tool ? { tools: c.tools.map((t) => (t.name === tool ? { ...t, on, used: on } : t)) } : {}), ...(typeof ask === "boolean" ? { ask } : {}), ...(typeof enabled === "boolean" ? { enabled, state: enabled ? "ready" : "off" } : {}) }));
      return state.connectors;
    },
    "connectors.retry": ({ id }) => (state.connectors = state.connectors.map((c) => (c.id !== id || c.state !== "signin" ? c : { ...c, state: "ready", signedIn: true, tools: [{ name: "search_docs", description: "Search the documents.", on: true, used: true }] }))),
    "connectors.remove": ({ id }) => (state.connectors = state.connectors.filter((c) => c.id !== id)),
    "chat.answer": ({ id, allow }) => {
      state.asked?.[id]?.(allow);
      return {};
    },

    // ---- coding mode, with canned behaviour ----
    "coding.state": () => state.coding,
    "coding.choose": () => (state.coding = { ...codingState("code"), messages: [], changes: [] }),
    "coding.close": () => (state.coding = codingState("fresh")),
    "coding.file": ({ path: file }) => {
      if (file.endsWith(".png")) throw new Error(`${file} is not a text file.`);
      return { path: file, text: file.endsWith(".md") ? "# Tiny shop\n\nA small sample project." : `// ${file}\nexport function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0); // a long line that runs past the edge of a narrow window to check sideways scrolling\n}\n` };
    },
    "coding.answer": ({ id, allow }) => {
      const pending = state.coding.pending.find((q) => q.id === id);
      state.coding = { ...state.coding, pending: state.coding.pending.filter((q) => q.id !== id) };
      pending?.resolve?.(allow);
      return {};
    },
    "coding.stop": () => {
      timers.forEach(clearTimeout);
      timers.clear();
      state.coding = { ...state.coding, running: false, pending: [], steps: [], messages: [...state.coding.messages, { role: "assistant", text: "Stopped. Files changed so far are kept; use Undo to put them back.", steps: state.coding.steps }] };
      emit({ type: "coding.done", stopReason: "stopped" });
      return {};
    },
    "coding.undo": () => (state.coding = { ...state.coding, changes: [] }),
    "coding.send": ({ text }) => {
      if (state.engine.state !== "ready") throw new Error("The model is not running yet.");
      state.coding = { ...state.coding, running: true, steps: [], changes: [], messages: [...state.coding.messages, { role: "user", text }] };
      const fail = /fail/i.test(text);
      const wantsDelete = /delete|remove/i.test(text);
      const script = [
        { type: "tool", ok: true, name: "list_files" },
        { type: "tool", ok: true, name: "read_file", path: "src/cart.js" },
        { type: "tool", ok: true, name: "edit_file", path: "src/cart.js", problem: null },
        { type: "tool", ok: true, name: "write_file", path: "src/discount.js", created: true, problem: null },
      ];
      const finish = () => {
        if (fail) {
          state.coding = { ...state.coding, running: false, steps: [] };
          emit({ type: "coding.error", message: "The model service could not be reached. Is the model still running?" });
          return;
        }
        state.coding = {
          ...state.coding,
          running: false,
          messages: [...state.coding.messages, { role: "assistant", text: "I added a `discount` helper in `src/discount.js` and used it in the cart total. Open the page to try it.", steps: state.coding.steps }],
          steps: [],
          changes: [{ path: "src/cart.js", kind: "changed" }, { path: "src/discount.js", kind: "created" }],
        };
        emit({ type: "coding.done", stopReason: "done" });
      };
      script.forEach((step, index) => later(() => {
        state.coding = { ...state.coding, steps: [...state.coding.steps, step] };
        emit({ type: "coding.step", step });
      }, 500 * (index + 1)));
      later(() => {
        if (!wantsDelete) return finish();
        const id = `q${++state.seq}`;
        state.coding = { ...state.coding, pending: [{ id, kind: "delete", path: "src/old-cart.js", resolve: finish }] };
        emit({ type: "coding.ask", id, kind: "delete", path: "src/old-cart.js" });
      }, 500 * (script.length + 1));
      return state.coding;
    },
  };

  return {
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
      timers.forEach(clearTimeout);
    },
  };
}
