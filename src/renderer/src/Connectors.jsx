import React, { useCallback, useEffect, useState } from "react";
import { call } from "./api.js";
import { LOGOS } from "./logos.js";

/** A connector's brand logo on a small tile, or its first letter when there is none. */
function Mark({ id, name }) {
  const logo = LOGOS[id];
  if (!logo) return <span className="libcard__mark" aria-hidden="true">{name[0]}</span>;
  return (
    <span className="libcard__mark libcard__mark--logo" data-tile={logo.light ? "dark" : "light"} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="20" height="20" focusable="false">
        {logo.parts.map((part) => <path key={part.d} d={part.d} fill={part.fill} />)}
      </svg>
    </span>
  );
}

const STATE_LABEL = { ready: "Connected", connecting: "Connecting", error: "Not connected", off: "Off", signin: "Needs sign-in", waiting: "Waiting for sign-in in your browser" };

function Connector({ connector, act }) {
  const [confirming, setConfirming] = useState(false);
  const where = connector.kind === "command" ? connector.command : connector.url;
  return (
    <li className="connector" data-state={connector.state}>
      <div className="connector__what">
        <h2 className="connector__name">{connector.library && LOGOS[connector.library] && <Mark id={connector.library} name={connector.name} />}{connector.name}</h2>
        <p className="model__tags">
          <span className="connector__state">{connector.enabled ? STATE_LABEL[connector.state] || connector.state : "Off"}</span>
          {connector.state === "ready" && <span>{connector.tools.length === 1 ? "1 tool" : `${connector.tools.length} tools`}</span>}
          <span>{connector.kind === "command" ? "Runs on this computer" : "Online service"}</span>
        </p>
        <p className="connector__where">{where}</p>
        {connector.state === "error" && <p className="model__error" role="alert">{connector.error}</p>}
        {connector.state === "ready" && connector.tools.length > 0 && (
          <details className="steps">
            <summary>What it can do</summary>
            <ul className="tools">
              {connector.tools.map((tool) => (
                <li key={tool.name}>
                  <label className="check check--top">
                    <input type="checkbox" checked={tool.on} onChange={(event) => act("connectors.update", { id: connector.id, tool: tool.name, on: event.target.checked })} />
                    <span><strong>{tool.name}</strong>{tool.description ? `: ${tool.description}` : ""}</span>
                  </label>
                </li>
              ))}
            </ul>
          </details>
        )}
        {connector.tools.some((tool) => tool.on && !tool.used) && (
          <p className="field__help">Too many tools are switched on across your connectors, so some of these are not in use. Untick the ones you do not need.</p>
        )}
        <label className="check">
          <input type="checkbox" checked={connector.ask} onChange={(event) => act("connectors.update", { id: connector.id, ask: event.target.checked })} />
          <span>Ask me before each use</span>
        </label>
      </div>
      <div className="model__do">
        {confirming ? (
          <div className="model__confirm" role="group" aria-label={`Remove ${connector.name}?`}>
            <span>Remove this connector?</span>
            <button type="button" className="btn btn--danger" onClick={() => act("connectors.remove", { id: connector.id })}>Remove</button>
            <button type="button" className="btn btn--quiet" onClick={() => setConfirming(false)}>Keep</button>
          </div>
        ) : (
          <>
            {connector.enabled && connector.state === "error" && <button type="button" className="btn btn--quiet" onClick={() => act("connectors.retry", { id: connector.id })}>Try again</button>}
            {connector.enabled && (connector.state === "signin" || connector.state === "waiting") && (
              <button type="button" className="btn btn--primary" onClick={() => act("connectors.retry", { id: connector.id })}>{connector.state === "waiting" ? "Open sign-in again" : "Sign in"}</button>
            )}
            {connector.signedIn && <button type="button" className="btn btn--quiet" onClick={() => act("connectors.signout", { id: connector.id })}>Sign out</button>}
            <button type="button" className="btn btn--quiet" aria-pressed={connector.enabled} onClick={() => act("connectors.update", { id: connector.id, enabled: !connector.enabled })}>
              {connector.enabled ? "Turn off" : "Turn on"}
            </button>
            <button type="button" className="btn btn--quiet" onClick={() => setConfirming(true)}>Remove</button>
          </>
        )}
      </div>
    </li>
  );
}

function AddForm({ onAdded, onCancel }) {
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [ask, setAsk] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onAdded(await call("connectors.addAny", { text, name, ask }));
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="form" onSubmit={submit} aria-label="Add your own connector">
      <div className="field">
        <label htmlFor="c-text">Connector address</label>
        <textarea id="c-text" rows={2} value={text} onChange={(event) => setText(event.target.value)} required spellCheck={false} autoComplete="off" placeholder="https://" aria-describedby="c-text-help" />
        <p id="c-text-help" className="field__help">Paste the connector's web address. If it needs a sign-in, your browser opens for that. A JSON setup from a connector's instructions also works here.</p>
      </div>
      <div className="field">
        <label htmlFor="c-name">Name (optional)</label>
        <input id="c-name" type="text" value={name} onChange={(event) => setName(event.target.value)} maxLength={40} autoComplete="off" />
      </div>
      <label className="check"><input type="checkbox" checked={ask} onChange={(event) => setAsk(event.target.checked)} /> <span>Ask me before each use</span></label>
      {error && <p className="model__error" role="alert">{error}</p>}
      <div className="form__actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? "Connecting…" : "Add connector"}</button>
        <button type="button" className="btn btn--quiet" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

const KIND_TAG = { online: "Online", local: "Runs on this computer" };

function Library({ library, busy, add }) {
  const [filter, setFilter] = useState("");
  const words = filter.trim().toLowerCase();
  const shown = library.filter((entry) => !words || `${entry.name} ${entry.about}`.toLowerCase().includes(words));
  return (
    <section className="library" aria-labelledby="library-title">
      <div className="library__head">
        <h2 id="library-title">Library</h2>
        <div className="field library__find">
          <label htmlFor="library-find" className="visually-hidden sr-only">Find a connector</label>
          <input id="library-find" type="text" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Find a connector" autoComplete="off" />
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="notice">Nothing in the library matches. You can still add it yourself below.</p>
      ) : (
        <ul className="library__grid">
          {shown.map((entry) => (
            <li key={entry.id} className="libcard">
              <Mark id={entry.id} name={entry.name} />
              <div className="libcard__what">
                <h3>{entry.name}</h3>
                <p>{entry.about}</p>
                <p className="model__tags">
                  <span>{KIND_TAG[entry.group]}</span>
                  <span>{entry.group === "local" ? "Needs Node.js" : entry.signIn ? "Sign-in" : "No sign-in"}</span>
                </p>
              </div>
              {entry.added ? (
                <span className="libcard__added">Added</span>
              ) : (
                <button type="button" className="btn btn--quiet btn--small" disabled={busy === entry.id} aria-label={`Add ${entry.name}`} onClick={() => add(entry.id)}>
                  {busy === entry.id ? "Adding…" : "Add"}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function Connectors({ onEvent }) {
  const [library, setLibrary] = useState([]);
  const [busy, setBusy] = useState(null);
  const [list, setList] = useState(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState(null);
  const refresh = useCallback(() => {
    call("connectors.library").then(setLibrary, () => {});
    return call("connectors.list").then(setList, (problem) => setError(problem.message));
  }, []);
  const addFromLibrary = async (id) => {
    setBusy(id);
    setError(null);
    try {
      setList(await call("connectors.addFromLibrary", { id }));
      setLibrary(await call("connectors.library"));
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    refresh();
    return onEvent((event) => {
      if (event.type === "connectors.changed" || event.type === "mock.reset") refresh();
    });
  }, [onEvent, refresh]);

  const act = async (method, params) => {
    setError(null);
    try {
      setList(await call(method, params));
      if (method === "connectors.remove") setLibrary(await call("connectors.library"));
    } catch (problem) {
      setError(problem.message);
    }
  };

  return (
    <main className="models">
      <header className="models__head">
        <h1>Connectors</h1>
        <p className="lead">Connectors give the assistant extra tools, such as your notes, files or other apps. They use the open MCP standard, so any MCP server works.</p>
      </header>
      {error && <p className="notice" role="alert">{error}</p>}
      {!list ? (
        <div aria-busy="true" aria-label="Loading connectors"><div className="skeleton skeleton--row" /><div className="skeleton skeleton--row" /></div>
      ) : (
        <>
          {list.length > 0 ? (
            <ul className="modellist">
              {list.map((connector) => <Connector key={connector.id} connector={connector} act={act} />)}
            </ul>
          ) : (
            !adding && <p className="notice">No connectors yet. Pick one from the library, or add your own.</p>
          )}
          {!adding && library.length > 0 && <Library library={library} busy={busy} add={addFromLibrary} />}
          {adding ? (
            <AddForm onAdded={(next) => { setList(next); setAdding(false); call("connectors.library").then(setLibrary, () => {}); }} onCancel={() => setAdding(false)} />
          ) : (
            <p className="connectors__add"><button type="button" className="btn btn--primary" onClick={() => setAdding(true)}>Add your own connector</button></p>
          )}
        </>
      )}
    </main>
  );
}
