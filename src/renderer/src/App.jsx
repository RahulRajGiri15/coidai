import React, { useCallback, useEffect, useRef, useState } from "react";
import { Menu, Plug, Plus, X } from "lucide-react";
import { call, subscribe } from "./api.js";
import { go, useRoute } from "./useRoute.js";
import Models from "./Models.jsx";
import Chat from "./Chat.jsx";
import ChatList from "./ChatList.jsx";
import Connectors from "./Connectors.jsx";
import Coding, { FileTree, useCoding } from "./Coding.jsx";

const ENGINE_LABEL = {
  stopped: "No model running",
  preparing: "Getting ready",
  "downloading-runner": "Setting up",
  loading: "Loading model",
  ready: "Ready",
  error: "Could not start",
};

// A card that can never be used is explained once, not at every start; a new reason is shown again.
const HIDDEN_NOTE = "hidden-card-note";

export default function App() {
  const route = useRoute();
  const [info, setInfo] = useState(null);
  const [models, setModels] = useState(null);
  const [engine, setEngine] = useState({ state: "stopped" });
  const [chats, setChats] = useState(null);
  const [failures, setFailures] = useState({});
  const [loadError, setLoadError] = useState(null);
  const [update, setUpdate] = useState(null); // { page, newer }
  const [drawer, setDrawer] = useState(false);
  const [hidCardNote, setHidCardNote] = useState(() => localStorage.getItem(HIDDEN_NOTE)); // the note the user has put away
  const listeners = useRef(new Set());
  const autoStarted = useRef(false);

  const refreshModels = useCallback(() => call("models.list").then(setModels), []);
  const refreshChats = useCallback(() => call("chats.list").then(setChats), []);

  const load = useCallback(async () => {
    setLoadError(null);
    // Asked apart from the rest: the app never waits for it and says nothing when it fails.
    call("updates.check").then(setUpdate, () => {});
    try {
      const [system, list, status, settings, saved] = await Promise.all([
        call("system.info"),
        call("models.list"),
        call("engine.status"),
        call("settings.get"),
        call("chats.list"),
      ]);
      setInfo(system);
      setModels(list);
      setEngine(status);
      setChats(saved);
      const installed = list.filter((model) => model.status === "installed");
      if (!installed.length) {
        go("/models");
      } else if (status.state === "stopped" && !autoStarted.current) {
        // Pick up where the user left off: load the model they used last.
        autoStarted.current = true;
        const wanted = installed.find((model) => model.id === settings.activeModel) || installed[installed.length - 1];
        call("engine.start", { modelId: wanted.id }).catch(() => {});
      }
    } catch (error) {
      setLoadError(error.message);
    }
  }, []);

  useEffect(() => {
    load();
    return subscribe((event) => {
      if (event.type === "engine.status") setEngine(event);
      if (event.type === "system.changed") {
        setInfo((now) => now && { ...now, gpu: event.gpu, cardNote: event.cardNote });
        refreshModels();
      }
      if (event.type === "models.progress") {
        setModels((list) => list?.map((model) => (model.id === event.id ? { ...model, status: "downloading", progress: event } : model)));
      }
      if (event.type === "models.done" || event.type === "models.failed") refreshModels();
      if (event.type === "models.failed") setFailures((all) => ({ ...all, [event.id]: event }));
      if (event.type === "models.done") setFailures((all) => ({ ...all, [event.id]: null }));
      if (event.type === "mock.reset") {
        autoStarted.current = false;
        setFailures({});
        load();
      }
      listeners.current.forEach((listener) => listener(event));
    });
  }, [load, refreshModels]);

  const onChatEvent = useCallback((listener) => {
    listeners.current.add(listener);
    return () => listeners.current.delete(listener);
  }, []);

  useEffect(() => setDrawer(false), [route.screen, route.id]);
  useEffect(() => {
    if (!drawer) return undefined;
    const onKey = (event) => event.key === "Escape" && setDrawer(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);

  const newChat = async () => {
    try {
      const chat = await call("chats.create", { mode: "chat" });
      await refreshChats();
      go(`/chat/${chat.id}`);
    } catch {
      // The empty chat screen still lets the user write; the first message tries again and shows the reason.
      go("/chat");
    }
  };

  const coding = useCoding(onChatEvent);
  const [viewing, setViewing] = useState(null);
  const openFile = async (file) => {
    setDrawer(false);
    setViewing({ path: file });
    try {
      setViewing(await call("coding.file", { path: file }));
    } catch (error) {
      setViewing({ path: file, error: error.message });
    }
  };
  const folderPath = coding.state?.folder?.path;
  useEffect(() => setViewing(null), [folderPath]);

  const active = models?.find((model) => model.id === engine.modelId);
  const slow = info?.cardNote && info.cardNote !== hidCardNote ? { hide: () => { localStorage.setItem(HIDDEN_NOTE, info.cardNote); setHidCardNote(info.cardNote); } } : null;
  const hideUpdate = () => {
    setUpdate((now) => ({ ...now, newer: null }));
    call("updates.hide", { version: update.newer }).catch(() => {});
  };
  const onModels = route.screen === "models";
  const onCode = route.screen === "code";
  const onConnectors = route.screen === "connectors";
  const full = onModels || onConnectors; // screens without a side list
  const sideName = onCode ? "files" : "chats";

  return (
    <div className="app">
      <header className="bar">
        {!full && (
          <button type="button" className="icon-btn bar__menu" aria-label={onCode ? "Files" : "Chats"} aria-expanded={drawer} onClick={() => setDrawer((open) => !open)}>
            <Menu size={18} aria-hidden="true" />
          </button>
        )}
        <a className="wordmark" href="#/chat">COID AI</a>
        <nav className="modes" aria-label="Mode">
          <a href="#/chat" aria-current={!full && !onCode ? "page" : undefined}>Chat</a>
          <a href="#/code" aria-current={onCode ? "page" : undefined}>Coding</a>
        </nav>
        <a className="icon-btn bar__plug" href="#/connectors" aria-label="Connectors" title="Connectors" aria-current={onConnectors ? "page" : undefined}>
          <Plug size={18} aria-hidden="true" />
        </a>
        <a className="engine" href="#/models" data-state={engine.state} aria-current={onModels ? "page" : undefined}>
          <span className="engine__name">{active ? active.name : "Models"}</span>
          <span className="engine__state">{ENGINE_LABEL[engine.state] || engine.state}</span>
        </a>
      </header>

      {update?.newer && (
        <div className="update" role="status">
          <span>New version {update.newer} is ready.</span>
          <a className="btn btn--quiet btn--small" href={update.page} target="_blank" rel="noreferrer">Download</a>
          <button type="button" className="btn btn--quiet btn--small" aria-label={`Hide the notice about version ${update.newer}`} onClick={hideUpdate}>Hide</button>
        </div>
      )}

      {loadError ? (
        <main className="center" role="alert">
          <h1>COID AI could not start</h1>
          <p>{loadError}</p>
          <button type="button" className="btn btn--primary" onClick={load}>Try again</button>
        </main>
      ) : onConnectors ? (
        <Connectors onEvent={onChatEvent} />
      ) : onModels ? (
        <Models info={info} models={models} engine={engine} failures={failures} refresh={refreshModels} clearFailure={(id) => setFailures((all) => ({ ...all, [id]: null }))} />
      ) : (
        <div className="work">
          <aside className="side" data-open={drawer} aria-label={onCode ? "Project files" : "Chats"}>
            {onCode ? (
              <>
                <button type="button" className="icon-btn side__close side__close--alone" aria-label="Close files" onClick={() => setDrawer(false)}>
                  <X size={18} aria-hidden="true" />
                </button>
                <FileTree coding={coding} onOpenFile={openFile} current={viewing?.path} />
              </>
            ) : (
              <>
                <div className="side__head">
                  <button type="button" className="btn btn--quiet side__new" onClick={newChat}>
                    <Plus size={16} aria-hidden="true" /> New chat
                  </button>
                  <button type="button" className="icon-btn side__close" aria-label="Close chats" onClick={() => setDrawer(false)}>
                    <X size={18} aria-hidden="true" />
                  </button>
                </div>
                <ChatList chats={chats} currentId={route.id} refresh={refreshChats} />
              </>
            )}
          </aside>
          {drawer && <button type="button" className="scrim" aria-label={`Close ${sideName}`} onClick={() => setDrawer(false)} />}
          {onCode ? (
            <Coding coding={coding} engine={engine} models={models} slow={slow} viewing={viewing} closeFile={() => setViewing(null)} />
          ) : (
            <Chat chatId={route.id} engine={engine} models={models} slow={slow} onChatEvent={onChatEvent} refreshChats={refreshChats} newChat={newChat} />
          )}
        </div>
      )}
    </div>
  );
}
