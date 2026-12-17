// Tries coding mode with a real model from the command line.
//   node dev/code.mjs <model id> <folder> "task"
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCore } from "../src/core/core.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [modelId, folder, task] = process.argv.slice(2);
const core = await createCore({ dataDir: process.env.COID_AI_DATA || path.join(root, ".data"), pickFolder: async () => folder });
core.on((e) => {
  if (e.type === "coding.step") console.log("  ", JSON.stringify(e.step).slice(0, 220));
  if (e.type === "coding.ask") { console.log("   asked:", e.kind, e.path, "-> allowing"); core.call("coding.answer", { id: e.id, allow: true }); }
});
await core.call("engine.start", { modelId });
await core.call("coding.choose");
const ended = new Promise((resolve) => core.on((e) => { if (e.type === "coding.done" || e.type === "coding.error") resolve(e); }));
const started = Date.now();
await core.call("coding.send", { text: task });
const end = await ended;
console.log(`\n${end.type} after ${((Date.now() - started) / 1000).toFixed(0)} s:`, end.message || end.text);
console.log("changes:", JSON.stringify((await core.call("coding.state")).changes));
await core.close();
process.exit(0);
