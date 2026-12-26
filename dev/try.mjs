// Tries a real model on this computer from the command line, through the
// same core the app uses: downloads what is missing, loads the model, asks a
// question and reports how fast the answer came.
//
//   node dev/try.mjs <model id> [--download-only] ["question"]
//
// Files go to .data/ in the project (or COID_AI_DATA), not the app's own folder.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { createCore } from "../src/core/core.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.COID_AI_DATA || path.join(root, ".data");
const args = process.argv.slice(2);
const downloadOnly = args.includes("--download-only");
const [modelId, question = "Explain in about 150 words how a refrigerator keeps food cold."] = args.filter((a) => !a.startsWith("--"));

const core = await createCore({ dataDir });
const waitFor = (types) => new Promise((resolve) => { const off = core.on((e) => { if (types.includes(e.type)) { off(); resolve(e); } }); });
const gpuUsed = () => new Promise((resolve) => execFile("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"], { windowsHide: true }, (err, out) => resolve(err ? null : Number(String(out).trim()))));

const info = await core.call("system.info");
console.log(`computer: ${info.ramGb} GB memory, ${info.gpu ? `${info.gpu.name} ${info.gpu.vramGb} GB` : "no graphics card found"}, suggested ${info.recommended}`);
const model = (await core.call("models.list")).find((m) => m.id === modelId);
if (!model) { console.error(`unknown model: ${modelId}`); process.exit(1); }

if (model.status !== "installed") {
  let last = 0;
  core.on((e) => {
    if (e.type === "models.progress" && e.id === modelId && Date.now() - last > 15_000) { last = Date.now(); console.log(`download ${(e.received / 1e9).toFixed(2)} of ${(e.total / 1e9).toFixed(2)} GB`); }
  });
  const ended = waitFor(["models.done", "models.failed"]);
  await core.call("models.download", { id: modelId });
  const result = await ended;
  if (result.type === "models.failed") { console.error(`download failed: ${result.message}`); process.exit(1); }
  console.log("download finished and checked");
}
if (downloadOnly) { await core.close(); process.exit(0); }

core.on((e) => { if (e.type === "engine.status" && e.state !== "downloading-runner") console.log(`engine: ${e.state}${e.message ? ` (${e.message})` : ""}`); });
const before = await gpuUsed();
const loadStart = Date.now();
await core.call("engine.start", { modelId });
const { gpu, cardNote } = await core.call("system.info");
console.log(gpu ? `graphics card: ${gpu.usable === false ? "not used" : gpu.usable ? "used" : "not known"}${gpu.driver ? `; driver ${gpu.driver}` : ""}${cardNote ? ` (${cardNote})` : ""}` : "graphics card: none");
console.log(`loaded in ${((Date.now() - loadStart) / 1000).toFixed(1)} s; graphics memory used ${before} -> ${await gpuUsed()} MB`);

const chat = await core.call("chats.create");
let first = 0, text = "", thinking = "";
core.on((e) => { if (e.type === "chat.ask") { console.log("  asked:", e.connector, e.tool, JSON.stringify(e.args), "-> allowing"); core.call("chat.answer", { id: e.id, allow: true }); } });
core.on((e) => { if (e.type === "chat.activity") console.log("  web:", JSON.stringify(e.activity).slice(0, 200)); });
core.on((e) => { if (e.type === "chat.delta") { first ||= Date.now(); text += e.text || ""; thinking += e.thinking || ""; } });
const ended = waitFor(["chat.done", "chat.error"]);
const asked = Date.now();
await core.call("chat.send", { chatId: chat.id, text: question });
const end = await ended;
if (end.type === "chat.error") { console.error(`chat failed: ${end.message}`); await core.close(); process.exit(1); }
const seconds = (Date.now() - first) / 1000;
const tokens = end.usage?.completion_tokens || Math.round((text.length + thinking.length) / 4);
console.log(`first word after ${((first - asked) / 1000).toFixed(1)} s; ${tokens} tokens in ${seconds.toFixed(1)} s = ${(tokens / seconds).toFixed(1)} tokens a second${end.usage?.completion_tokens ? "" : " (estimated)"}`);
console.log(`thinking: ${thinking.length} characters; answer:\n${text.trim().slice(0, 900)}`);
console.log("sources:", JSON.stringify((await core.call("chats.get", { id: chat.id })).messages.at(-1)?.sources || []).slice(0, 500));
await core.call("chats.remove", { id: chat.id });
await core.close();
process.exit(0);
