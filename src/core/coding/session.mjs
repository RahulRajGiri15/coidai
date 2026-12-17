// Coding mode as the app sees it: one open folder, one conversation, one run
// at a time. The screen talks to this through the core's "coding.*" requests.

import { randomUUID } from "node:crypto";
import { openWorkspace } from "./workspace.mjs";
import { runCodingAgent } from "./agent.mjs";
import { createOpenAiProvider } from "./provider/openai.mjs";

const HISTORY_TURNS = 6;

/**
 * @param emit         sends an event to the screen
 * @param model        () => { baseUrl, apiKey, contextTokens } of the running model, or null
 * @param pickFolder   async () => folder path the user chose, or null
 * @param remember     async (folder | null) => saves the last folder
 */
export function createCodingSession({ emit, model, pickFolder, remember = async () => {}, fetchImpl = fetch, makeProvider = createOpenAiProvider }) {
  let workspace = null;
  let messages = []; // { role: "user" | "assistant", text, steps? }
  let run = null; // { controller, steps: [] }
  const waiting = new Map(); // question id -> resolve(boolean)

  const state = async () => ({
    folder: workspace ? { path: workspace.root, name: workspace.name } : null,
    tree: workspace ? await workspace.tree() : null,
    messages,
    running: Boolean(run),
    steps: run ? run.steps : [],
    pending: [...waiting.keys()].map((id) => ({ id, ...waiting.get(id).question })),
    changes: workspace ? await workspace.changes() : [],
  });

  function stop() {
    run?.controller.abort();
    waiting.forEach((entry) => entry.resolve(false));
    waiting.clear();
  }

  async function open(dir) {
    if (run) throw new Error("Wait for the current task, or stop it, before changing folder.");
    workspace = await openWorkspace(dir);
    messages = [];
    await remember(workspace.root);
    return state();
  }

  const ask = (question) =>
    new Promise((resolve) => {
      const id = randomUUID();
      waiting.set(id, { question, resolve });
      emit({ type: "coding.ask", id, ...question });
    });

  const methods = {
    "coding.state": state,
    "coding.choose": async () => {
      const dir = await pickFolder();
      return dir ? open(dir) : state();
    },
    "coding.close": async () => {
      if (run) throw new Error("Stop the current task first.");
      workspace = null;
      messages = [];
      await remember(null);
      return state();
    },
    "coding.file": async ({ path: file }) => {
      if (!workspace) throw new Error("Choose a folder first.");
      const { rel, text } = await workspace.readText(file);
      return { path: rel, text: text.slice(0, 200_000) };
    },
    "coding.answer": async ({ id, allow }) => {
      const entry = waiting.get(id);
      if (entry) {
        waiting.delete(id);
        entry.resolve(Boolean(allow));
      }
      return {};
    },
    "coding.stop": async () => {
      stop();
      return {};
    },
    "coding.undo": async () => {
      if (!workspace) throw new Error("Choose a folder first.");
      if (run) throw new Error("Stop the current task first.");
      await workspace.undo();
      return state();
    },
    "coding.send": async ({ text }) => {
      const content = String(text || "").trim();
      if (!content) throw new Error("Describe what you want done first.");
      if (!workspace) throw new Error("Choose a folder first.");
      if (run) throw new Error("Wait for the current task, or stop it.");
      const running = model();
      if (!running) throw new Error("The model is not running yet.");

      // Each task starts a fresh undo point: "Undo" takes back the last task.
      workspace.forget();
      messages = [...messages, { role: "user", text: content }];
      const mine = { controller: new AbortController(), steps: [] };
      run = mine;
      // A slow computer can need many minutes for one long file; the user has Stop.
      const provider = makeProvider({ model: "local", baseUrl: `${running.baseUrl}/v1`, apiKey: running.apiKey, fetchImpl, timeoutMs: 15 * 60_000 });
      const history = messages.slice(-HISTORY_TURNS * 2).map(({ role, text: t }) => ({ role, text: t }));
      while (history.length > 1 && history[0].role !== "user") history.shift();

      (async () => {
        let event;
        try {
          const result = await runCodingAgent({
            provider,
            workspace,
            history,
            ask,
            // About three characters fit in a token; a small model holds less.
            budgetChars: Math.min(13_000, Math.round((running.contextTokens || 8192) * 1.5)),
            signal: mine.controller.signal,
            onEvent: (step) => {
              if (step.type !== "thinking") mine.steps.push(step);
              emit({ type: "coding.step", step });
            },
          });
          messages = [...messages, { role: "assistant", text: result.text, steps: mine.steps, stopReason: result.stopReason }];
          event = { type: "coding.done", text: result.text, stopReason: result.stopReason };
        } catch (error) {
          const stopped = mine.controller.signal.aborted;
          const text = stopped ? "Stopped. Files changed so far are kept; use Undo to put them back." : null;
          if (stopped) messages = [...messages, { role: "assistant", text, steps: mine.steps, stopReason: "stopped" }];
          else messages = messages.slice(0, -1).concat({ ...messages[messages.length - 1], failed: true });
          event = stopped ? { type: "coding.done", text, stopReason: "stopped" } : { type: "coding.error", message: /^The model returned an error/.test(error.message || "") ? "The model could not answer. The task may be too large for this model: try a smaller step." : error.message || "The task stopped unexpectedly." };
        }
        if (run === mine) run = null;
        waiting.clear();
        emit(event);
      })();
      return state();
    },
  };

  return { methods, stop, open, get busy() { return Boolean(run); } };
}
