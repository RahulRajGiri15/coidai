// The coding assistant: a model that works on a real folder through tools.
//
// One round is: ask the model what to do -> run the tools it asked for ->
// give it the results -> ask again. It ends when the model answers without
// asking for a tool. Small local models hold little at once, so tool results
// are kept short and old ones are shortened as the run goes on.

import { parse } from "@babel/parser";
import { WorkspaceError, READ_LINES } from "./workspace.mjs";
import { runCommand, COMMAND_TIMEOUT_MS } from "./command.mjs";

export const TOOL_SPECS = [
  {
    name: "list_files",
    description: "List the files and folders of the project.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "read_file",
    description: `Read a file. Long files come ${READ_LINES} lines at a time; pass from_line to read further. Always read a file before you edit it.`,
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Path inside the project, e.g. src/app.js" }, from_line: { type: "integer", description: "First line to show (default 1)." } },
      required: ["path"],
    },
  },
  {
    name: "search",
    description: "Find lines that contain a piece of text, across the whole project.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "write_file",
    description: "Create a new file, or replace the whole content of a file. For a small change to an existing file use edit_file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string", description: "The complete content of the file." } },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "Replace one exact piece of text in an existing file. old_text must be copied exactly from the file and appear only once.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "delete_file",
    description: "Delete one file. The user is asked to allow it first.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "run_command",
    description:
      "Run one command in the project, for example: npm install, npm test, node app.js, python main.py, git status. The user is asked to allow it first. It gets no keyboard input and is stopped after a few minutes, so never start a server or a watcher with it (npm start, npm run dev): tell the user that command instead.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "The whole command line." }, folder: { type: "string", description: "Folder inside the project to run it in. Leave out for the project folder." } },
      required: ["command"],
    },
  },
];

export function buildSystemPrompt({ name, listing }) {
  return [
    `You are COID AI in coding mode, working in the user's project folder "${name}" on their own computer.`,
    "You change the project only through the tools. Rules:",
    "- Look before you change: list_files, then read_file the files that matter.",
    "- Make the change with write_file (new or whole file) or edit_file (small change). Never paste a whole file into your answer instead of writing it.",
    "- Paths are relative to the project folder, with forward slashes, e.g. src/app.js.",
    "- If a tool reports an error, read the message and try again differently.",
    "- Use run_command to install packages, run tests or run a script, and read its output: if it failed, fix the cause and run it again. Do not use it to start a server or anything that keeps running; give the user that command instead.",
    "- When the work is done, answer in two or three plain sentences: what you changed and anything the user must do next.",
    "- For a question that needs no change, just answer it.",
    "",
    "Files in the project right now:",
    listing,
  ].join("\n");
}

export function formatTree({ entries, truncated }, limit = 150) {
  if (!entries.length) return "(the folder is empty)";
  const lines = entries.slice(0, limit).map((entry) => (entry.dir ? `${entry.path}/` : entry.path));
  if (truncated || entries.length > limit) lines.push(`... and more (${entries.length}${truncated ? "+" : ""} entries in total)`);
  return lines.join("\n");
}

const SCRIPT = /\.(m?js|cjs|jsx|ts|tsx)$/i;

/** A quick syntax check after a write, so the model hears about a slip at once. */
export function syntaxProblem(file, content) {
  try {
    if (/\.json$/i.test(file)) JSON.parse(content);
    else if (SCRIPT.test(file)) {
      parse(content, { sourceType: "unambiguous", errorRecovery: false, plugins: [/\.tsx?$/i.test(file) ? "typescript" : null, /\.(jsx|tsx|js)$/i.test(file) ? "jsx" : null].filter(Boolean) });
    }
    return null;
  } catch (error) {
    return String(error.message).split("\n")[0].slice(0, 200);
  }
}

async function runTool(call, { workspace, ask, signal }) {
  const args = call.args || {};
  if (call.argsError) throw new WorkspaceError(`The arguments were not valid JSON (${call.argsError}). Send the call again.`);
  switch (call.name) {
    case "list_files":
      return { content: formatTree(await workspace.tree()), event: { name: call.name } };
    case "read_file": {
      const { rel, text } = await workspace.readText(args.path);
      const lines = text.split(/\r?\n/);
      const from = Math.max(1, Math.min(Number(args.from_line) || 1, lines.length));
      const shown = lines.slice(from - 1, from - 1 + READ_LINES);
      const to = from + shown.length - 1;
      const more = to < lines.length ? `\n(lines ${from}-${to} of ${lines.length}; call read_file with from_line ${to + 1} for more)` : "";
      return { content: `${rel}\n${shown.map((line, i) => `${from + i}| ${line.slice(0, 400)}`).join("\n")}${more}`, event: { name: call.name, path: rel } };
    }
    case "search": {
      const hits = await workspace.search(args.text);
      return { content: hits.length ? hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join("\n") : "No matches.", event: { name: call.name, text: String(args.text).slice(0, 60), count: hits.length } };
    }
    case "write_file": {
      const { rel, created } = await workspace.write(args.path, args.content);
      const problem = syntaxProblem(rel, args.content);
      return {
        content: `${created ? "Created" : "Replaced"} ${rel} (${String(args.content).split("\n").length} lines).${problem ? ` WARNING, the file has a syntax error: ${problem}. Fix it.` : ""}`,
        event: { name: call.name, path: rel, created, problem },
      };
    }
    case "edit_file": {
      const { rel } = await workspace.edit(args.path, args.old_text, args.new_text);
      const problem = syntaxProblem(rel, (await workspace.readText(rel)).text);
      return { content: `Edited ${rel}.${problem ? ` WARNING, the file now has a syntax error: ${problem}. Fix it.` : ""}`, event: { name: call.name, path: rel, problem } };
    }
    case "delete_file": {
      const { rel } = await workspace.locate(args.path);
      if (!(await ask({ kind: "delete", path: rel }))) throw new WorkspaceError(`The user did not allow deleting ${rel}. Leave the file in place.`);
      await workspace.remove(rel);
      return { content: `Deleted ${rel}.`, event: { name: call.name, path: rel } };
    }
    case "run_command": {
      const command = String(args.command || "").trim();
      if (!command) throw new WorkspaceError("A command is required.");
      if (command.length > 600 || /[\r\n]/.test(command)) throw new WorkspaceError("Give one short command on a single line.");
      const folder = args.folder && !/^\.?\/?$/.test(String(args.folder).trim()) ? await workspace.locate(args.folder) : { rel: "", full: workspace.root };
      if (!(await ask({ kind: "command", command, folder: folder.rel }))) throw new WorkspaceError("The user did not allow that command. Do not run it; carry on without it or tell the user what to run.");
      const result = await runCommand({ command, cwd: folder.full, signal });
      const status = result.timedOut ? `stopped after ${Math.round(COMMAND_TIMEOUT_MS / 60000)} minutes (it did not finish)` : result.code === 0 ? "finished without errors" : `failed with exit code ${result.code}`;
      return { content: `The command ${status}.\n${result.output || "(no output)"}`, event: { name: call.name, command: command.slice(0, 120), code: result.code, timedOut: result.timedOut } };
    }
    default:
      throw new WorkspaceError(`There is no tool called "${call.name}". Use one of: ${TOOL_SPECS.map((t) => t.name).join(", ")}.`);
  }
}

const sizeOf = (message) => (message.text || "").length + (message.results || []).reduce((n, r) => n + r.content.length, 0) + JSON.stringify(message.toolCalls || []).length;

/**
 * Keeps the conversation within what the model can hold: the oldest tool
 * results and file contents are cut down first; the user's messages stay.
 */
export function fitConversation(convo, budgetChars) {
  let total = convo.reduce((n, m) => n + sizeOf(m), 0);
  for (let i = 0; i < convo.length - 2 && total > budgetChars; i++) {
    const message = convo[i];
    const before = sizeOf(message);
    if (message.role === "tool") {
      for (const result of message.results) if (result.content.length > 160) result.content = `${result.content.slice(0, 120)}\n(shortened; read the file again if you need it)`;
    } else if (message.role === "assistant") {
      for (const call of message.toolCalls || []) {
        for (const key of ["content", "old_text", "new_text"]) {
          if (typeof call.args?.[key] === "string" && call.args[key].length > 160) call.args[key] = `${call.args[key].slice(0, 120)} (shortened)`;
        }
      }
    }
    total -= before - sizeOf(message);
  }
  return convo;
}

/**
 * @param provider   { generate({ system, messages, tools, signal }) }
 * @param workspace  from openWorkspace()
 * @param history    earlier turns: [{ role: "user" | "assistant", text }]
 * @param ask        async ({ kind, path }) => boolean, for actions that need a yes
 * @returns { text, steps, stopReason }
 */
export async function runCodingAgent({ provider, workspace, history, ask = async () => false, onEvent = () => {}, signal, maxSteps = 20, budgetChars = 13_000 }) {
  const system = buildSystemPrompt({ name: workspace.name, listing: formatTree(await workspace.tree(), 80) });
  const convo = history.map((m) => (m.role === "assistant" ? { role: "assistant", text: m.text, toolCalls: [] } : { role: "user", text: m.text }));
  let empty = 0;
  let repeats = 0;
  let lastCall = "";

  for (let step = 1; step <= maxSteps; step++) {
    signal?.throwIfAborted();
    onEvent({ type: "thinking", step });
    const reply = await provider.generate({ system, messages: fitConversation(convo, budgetChars), tools: TOOL_SPECS, signal });
    const { message } = reply;
    const calls = message.toolCalls || [];
    const text = (message.text || "").trim();

    if (!calls.length) {
      if (text) return { text, steps: step, stopReason: "done" };
      if (++empty > 2) return { text: "The model stopped answering before the work was finished. Try again, or ask for a smaller step.", steps: step, stopReason: "empty_reply" };
      convo.push({ role: "user", text: "Your last reply was empty. Continue: call a tool, or give your final answer." });
      continue;
    }

    // A small model can get stuck asking for the same thing over and over.
    const signature = JSON.stringify(calls.map((c) => [c.name, c.args]));
    repeats = signature === lastCall ? repeats + 1 : 0;
    lastCall = signature;
    if (repeats >= 2) return { text: "I kept repeating the same step without getting further, so I stopped. Try describing the task in a smaller step.", steps: step, stopReason: "stuck" };

    convo.push(message);
    if (text) onEvent({ type: "note", text });
    const results = [];
    for (const call of calls) {
      signal?.throwIfAborted();
      try {
        const result = await runTool(call, { workspace, ask, signal });
        onEvent({ type: "tool", ok: true, ...result.event });
        // One result never takes more than about half of what the model can hold.
        const room = Math.max(1500, Math.round(budgetChars * 0.55));
        results.push({ id: call.id, name: call.name, content: result.content.length > room ? `${result.content.slice(0, room)}\n(cut short: it is too long to show whole; ask for a smaller part)` : result.content });
      } catch (error) {
        // A locked file or a folder where a file was expected is the model's to work around, like any other tool problem.
        const fileProblem = typeof error?.code === "string" && /^E[A-Z]+$/.test(error.code) && !signal?.aborted;
        if (fileProblem) error = new WorkspaceError({ EISDIR: "That path is a folder, not a file.", ENOTDIR: "Part of that path is a file, not a folder.", EBUSY: "That file is in use by another program.", EPERM: "That file cannot be changed (it is in use or protected).", EACCES: "That file cannot be changed (it is protected).", ENOENT: "That file or folder does not exist.", ENOSPC: "The disk is full." }[error.code] || "The file could not be read or changed.");
        if (!(error instanceof WorkspaceError)) throw error;
        onEvent({ type: "tool", ok: false, name: call.name, path: typeof call.args?.path === "string" ? call.args.path : null, message: error.message });
        results.push({ id: call.id, name: call.name, content: `Error: ${error.message}`, isError: true });
      }
    }
    convo.push({ role: "tool", results });
  }
  return { text: "I ran out of steps before finishing. What is done so far is saved. Send another message to continue.", steps: maxSteps, stopReason: "max_steps" };
}
