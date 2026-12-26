import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUp, File, Folder, FolderOpen, Square } from "lucide-react";
import { call } from "./api.js";
import Markdown from "./Markdown.jsx";
import { EngineNotice } from "./Chat.jsx";

const STARTERS = [
  "Explain what this project does and how it is organised.",
  "Make a simple to-do list web page with index.html, style.css and app.js.",
  "Find where the app starts and add a short comment that explains it.",
];

/** One line of plain words for one thing the assistant did. */
export function describeStep(step) {
  if (step.type === "note") return step.text;
  if (!step.ok) return `Could not ${{ read_file: "read", write_file: "write", edit_file: "edit", delete_file: "delete", search: "search", list_files: "list the files", run_command: "run the command" }[step.name] || "do that"}${step.path ? ` ${step.path}` : ""}: ${step.message}`;
  switch (step.name) {
    case "list_files": return "Looked at the files";
    case "read_file": return `Read ${step.path}`;
    case "search": return `Searched for "${step.text}", ${step.count} found`;
    case "write_file": return `${step.created ? "Created" : "Rewrote"} ${step.path}${step.problem ? " (it has a mistake, fixing)" : ""}`;
    case "edit_file": return `Edited ${step.path}${step.problem ? " (it has a mistake, fixing)" : ""}`;
    case "delete_file": return `Deleted ${step.path}`;
    case "run_command": return `Ran ${step.command}: ${step.timedOut ? "stopped, it took too long" : step.code === 0 ? "worked" : "failed, looking at why"}`;
    default: return step.name;
  }
}

/** Coding mode's state, shared by the file list at the side and the main screen. */
export function useCoding(onEvent) {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const refresh = useCallback(() => call("coding.state").then(setState, (e) => setError(e.message)), []);

  useEffect(() => {
    refresh();
    return onEvent((event) => {
      if (event.type === "coding.step" && event.step.type !== "thinking") setState((s) => (s ? { ...s, steps: [...s.steps, event.step] } : s));
      if (event.type === "coding.ask" || event.type === "coding.done" || event.type === "mock.reset") refresh();
      if (event.type === "coding.error") {
        setError(event.message);
        refresh();
      }
    });
  }, [onEvent, refresh]);

  const act = useCallback(async (method, params) => {
    setError(null);
    try {
      setState(await call(method, params));
    } catch (e) {
      setError(e.message);
    }
  }, []);

  return { state, error, setError, act, refresh };
}

export function FileTree({ coding, onOpenFile, current }) {
  const { state, act } = coding;
  if (!state) return <div className="skeleton" aria-busy="true" aria-label="Loading files" />;
  if (!state.folder) return <p className="side__empty">No folder is open yet.</p>;
  const { entries, truncated } = state.tree;
  return (
    <>
      <div className="side__head">
        <p className="side__folder" title={state.folder.path}>
          <FolderOpen size={16} aria-hidden="true" /> <span>{state.folder.name}</span>
        </p>
        <button type="button" className="btn btn--quiet btn--small" disabled={state.running} onClick={() => act("coding.choose")}>Change</button>
      </div>
      {entries.length ? (
        <ul className="tree" aria-label={`Files in ${state.folder.name}`}>
          {entries.map((entry) => {
            const depth = entry.path.split("/").length - 1;
            const name = entry.path.split("/").pop();
            return (
              <li key={entry.path} style={{ "--depth": depth }}>
                {entry.dir ? (
                  <span className="tree__dir"><Folder size={14} aria-hidden="true" /> {name}</span>
                ) : (
                  <button type="button" className="tree__file" aria-current={current === entry.path ? "true" : undefined} onClick={() => onOpenFile(entry.path)}>
                    <File size={14} aria-hidden="true" /> <span>{name}</span>
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="side__empty">This folder is empty. Ask for something to be made.</p>
      )}
      {truncated && <p className="side__empty">Only the first part of a very large folder is shown.</p>}
    </>
  );
}

function Steps({ steps, live }) {
  if (!steps?.length) return null;
  const list = (
    <ol className="steps__list">
      {steps.map((step, index) => (
        <li key={index} data-ok={step.type === "note" || step.ok ? "true" : "false"}>{describeStep(step)}</li>
      ))}
    </ol>
  );
  if (live) return <div className="steps">{list}</div>;
  return (
    <details className="steps">
      <summary>{steps.length === 1 ? "1 step" : `${steps.length} steps`}</summary>
      {list}
    </details>
  );
}

export default function Coding({ coding, engine, models, slow, viewing, closeFile }) {
  const { state, error, setError, act } = coding;
  const [draft, setDraft] = useState("");
  const [confirmUndo, setConfirmUndo] = useState(false);
  const input = useRef(null);
  const scroller = useRef(null);

  useLayoutEffect(() => {
    const box = input.current;
    if (!box) return;
    box.style.blockSize = "auto";
    box.style.blockSize = `${Math.min(box.scrollHeight + 1, 200)}px`;
    box.style.overflowY = box.scrollHeight > 200 ? "auto" : "hidden";
  }, [draft, state?.folder, viewing]);

  const count = (state?.messages.length || 0) + (state?.steps.length || 0) + (state?.pending.length || 0);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, state?.running]);
  useEffect(() => setConfirmUndo(false), [state?.changes.length, state?.running]);

  if (!state) {
    return (
      <main className="chat" aria-busy="true" aria-label="Opening coding mode">
        <div className="chat__scroll"><div className="chat__column"><div className="skeleton skeleton--head" /><div className="skeleton skeleton--text" /></div></div>
      </main>
    );
  }

  if (!state.folder) {
    return (
      <main className="chat">
        <div className="chat__scroll">
          <div className="chat__column">
            <div className="chat__empty">
              <h1>Choose a project folder</h1>
              <p>COID AI reads and edits files only inside the folder you pick. File changes can be undone, and it asks before deleting a file or running a command.</p>
              <button type="button" className="btn btn--primary" onClick={() => act("coding.choose")}>
                <FolderOpen size={16} aria-hidden="true" /> Choose folder
              </button>
              {error && <p className="notice" role="alert">{error}</p>}
            </div>
          </div>
        </div>
      </main>
    );
  }

  if (viewing) {
    return (
      <main className="chat viewer">
        <div className="viewer__head">
          <button type="button" className="btn btn--quiet btn--small" onClick={closeFile}>
            <ArrowLeft size={14} aria-hidden="true" /> Back
          </button>
          <h1 className="viewer__name">{viewing.path}</h1>
        </div>
        {viewing.error ? <p className="notice" role="alert">{viewing.error}</p> : viewing.text === undefined ? <div className="skeleton skeleton--block" aria-busy="true" /> : <pre className="viewer__text" tabIndex={0}><code>{viewing.text || "(empty file)"}</code></pre>}
      </main>
    );
  }

  const ready = engine.state === "ready";
  const submit = (event) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || !ready || state.running) return;
    setDraft("");
    act("coding.send", { text });
  };
  const onKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) submit(event);
  };
  const empty = !state.messages.length;

  return (
    <main className="chat">
      <div className="chat__scroll" ref={scroller}>
        <div className="chat__column">
          {empty ? (
            <div className="chat__empty">
              <h1>What should be built?</h1>
              <p>Working in {state.folder.name}. Describe the change; the files are edited for you.</p>
              <ul className="starters">
                {STARTERS.map((text) => (
                  <li key={text}>
                    <button type="button" className="starter" onClick={() => { setDraft(text); input.current?.focus(); }}>{text}</button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <ol className="messages">
              {state.messages.map((message, index) => (
                <li key={index} className="message" data-role={message.role}>
                  <span className="visually-hidden sr-only">{message.role === "user" ? "You" : "COID AI"}</span>
                  {message.role === "user" ? (
                    <p className="message__text">{message.text}</p>
                  ) : (
                    <>
                      <Steps steps={message.steps} />
                      <Markdown text={message.text} />
                    </>
                  )}
                  {message.failed && <p className="message__meta">This task did not finish.</p>}
                </li>
              ))}
              {state.running && (
                <li className="message" data-role="assistant" aria-live="polite">
                  <span className="visually-hidden sr-only">COID AI</span>
                  <Steps steps={state.steps} live />
                  <p className="working"><span className="spinner" aria-hidden="true" /> Working</p>
                </li>
              )}
            </ol>
          )}
          {state.pending.map((question) => {
            const answer = (allow) => call("coding.answer", { id: question.id, allow }).then(coding.refresh, (problem) => setError(problem.message));
            return question.kind === "command" ? (
              <div key={question.id} className="notice notice--row" role="group" aria-live="assertive" aria-label="Permission needed">
                <span>
                  Run this command{question.folder ? ` in ${question.folder}` : ""}? It cannot be undone.
                  <code className="ask__args">{question.command}</code>
                </span>
                <button type="button" className="btn btn--primary btn--small" onClick={() => answer(true)}>Run it</button>
                <button type="button" className="btn btn--quiet btn--small" onClick={() => answer(false)}>Don't run</button>
              </div>
            ) : (
              <div key={question.id} className="notice notice--row" role="group" aria-live="assertive" aria-label="Permission needed">
                <span>Delete {question.path}?</span>
                <button type="button" className="btn btn--danger btn--small" onClick={() => answer(true)}>Delete</button>
                <button type="button" className="btn btn--quiet btn--small" onClick={() => answer(false)}>Keep the file</button>
              </div>
            );
          })}
          {error && (
            <p className="notice notice--row" role="alert">
              <span>{error}</span>
              <button type="button" className="btn btn--quiet btn--small" onClick={() => setError(null)}>Dismiss</button>
            </p>
          )}
        </div>
      </div>

      <div className="composer">
        <div className="chat__column">
          <EngineNotice engine={engine} models={models} slow={slow} />
          {!state.running && state.changes.length > 0 && (
            <div className="notice notice--row changes">
              <span>
                Last task changed {state.changes.length === 1 ? "1 file" : `${state.changes.length} files`}: {state.changes.slice(0, 4).map((c) => c.path).join(", ")}{state.changes.length > 4 ? " and more" : ""}
              </span>
              {confirmUndo ? (
                <>
                  <button type="button" className="btn btn--danger btn--small" onClick={() => act("coding.undo")}>Undo it</button>
                  <button type="button" className="btn btn--quiet btn--small" onClick={() => setConfirmUndo(false)}>Keep</button>
                </>
              ) : (
                <button type="button" className="btn btn--quiet btn--small" onClick={() => setConfirmUndo(true)}>Undo</button>
              )}
            </div>
          )}
          <form className="composer__box" onSubmit={submit}>
            <label className="visually-hidden sr-only" htmlFor="task">Task</label>
            <textarea id="task" ref={input} rows={1} value={draft} placeholder={ready ? "Describe what to build or change" : "Waiting for the model"} onChange={(event) => setDraft(event.target.value)} onKeyDown={onKeyDown} />
            {state.running ? (
              <button type="button" className="btn btn--quiet composer__send" onClick={() => call("coding.stop").catch((problem) => setError(problem.message))}>
                <Square size={14} aria-hidden="true" /> Stop
              </button>
            ) : (
              <button type="submit" className="btn btn--primary composer__send" disabled={!draft.trim() || !ready}>
                <ArrowUp size={16} aria-hidden="true" /> Send
              </button>
            )}
          </form>
          <p className="composer__hint">It edits files only in this folder. A command you allow can change other things and cannot be undone. Check its work.</p>
        </div>
      </div>
    </main>
  );
}
