import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Globe, Square } from "lucide-react";
import { call } from "./api.js";
import { go } from "./useRoute.js";
import Markdown from "./Markdown.jsx";

const STARTERS = ["Explain how a hash map works", "Write a Python script that renames files by date", "Plan a three-day trip on a small budget"];

/** What the user should know about the model right now. `slow` is set while the graphics card is there but not used. */
export function EngineNotice({ engine, models, slow }) {
  if (engine.state === "ready") {
    if (!slow) return null;
    return (
      <div className="notice notice--row" role="status">
        <span>The graphics card is not in use, so answers take longer.</span>
        <a className="btn btn--quiet" href="#/models">See why</a>
        <button type="button" className="btn btn--quiet" onClick={slow.hide}>Hide</button>
      </div>
    );
  }
  const installed = models?.filter((model) => model.status === "installed") || [];
  if (engine.state === "error") {
    return (
      <div className="notice notice--row" role="alert">
        <span>The model could not start. {engine.message}</span>
        {engine.modelId && (
          <button type="button" className="btn btn--quiet" onClick={() => call("engine.start", { modelId: engine.modelId }).catch(() => {})}>Try again</button>
        )}
        <a className="btn btn--quiet" href="#/models">Models</a>
      </div>
    );
  }
  if (engine.state === "stopped") {
    return (
      <div className="notice notice--row">
        <span>{installed.length ? "No model is running." : "Download a model to start chatting."}</span>
        <a className="btn btn--primary" href="#/models">{installed.length ? "Choose a model" : "Get a model"}</a>
      </div>
    );
  }
  const total = engine.total || 0;
  const text =
    engine.state === "downloading-runner"
      ? `Setting up the model runner${total ? `, ${Math.round((engine.received / total) * 100)}%` : ""}. This happens once.`
      : engine.state === "loading"
        ? "Loading the model into memory. The first time takes a little longer."
        : "Getting ready.";
  return (
    <div className="notice notice--row" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}

const siteOf = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** One line of plain words for one trip to the web. */
export function describeActivity(activity) {
  if (activity.kind === "connector") {
    if (activity.pending) return `Using ${activity.connector}: ${activity.tool}`;
    if (activity.failed === "not allowed") return `${activity.connector}: ${activity.tool} was not allowed`;
    if (activity.failed) return `${activity.connector}: ${activity.tool} did not work: ${activity.failed}`;
    return `Used ${activity.connector}: ${activity.tool}`;
  }
  if (activity.kind === "search") {
    if (activity.pending) return `Searching the web for "${activity.query || ""}"`;
    if (activity.failed) return `The search did not work: ${activity.failed}`;
    return `Searched for "${activity.query}"`;
  }
  if (activity.pending) return `Reading ${siteOf(activity.url || "")}`;
  if (activity.failed) return `Could not read ${siteOf(activity.url || "the page")}: ${activity.failed}`;
  return `Read ${siteOf(activity.url)}`;
}

function Sources({ sources }) {
  if (!sources?.length) return null;
  // Several pages from one site would all read the same, so those show the page's title instead.
  const repeated = (source) => sources.filter((other) => siteOf(other.url) === siteOf(source.url)).length > 1;
  return (
    <ul className="sources" aria-label="Sources">
      {sources.map((source) => (
        <li key={source.url}>
          <a href={source.url} target="_blank" rel="noreferrer" title={`${source.title || ""} ${source.url}`.trim()}>{repeated(source) && source.title ? source.title : siteOf(source.url)}</a>
        </li>
      ))}
    </ul>
  );
}

export default function Chat({ chatId, engine, models, slow, onChatEvent, refreshChats, newChat }) {
  const [question, setQuestion] = useState(null); // a connector use waiting for a yes or no
  const answer = (allow) => {
    const id = question.id;
    setQuestion(null);
    call("chat.answer", { id, allow }).catch(() => {});
  };
  const [web, setWeb] = useState(true);
  useEffect(() => {
    call("settings.get").then((settings) => setWeb(settings.web !== false), () => {});
  }, []);
  const toggleWeb = () => {
    const next = !web;
    setWeb(next);
    call("settings.set", { web: next }).catch(() => setWeb(!next));
  };
  const [chat, setChat] = useState(null);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState("");
  const [reply, setReply] = useState(null); // { text, thinking } while the model writes
  const [error, setError] = useState(null);
  const scroller = useRef(null);
  const input = useRef(null);
  const stick = useRef(true);
  const pendingFirst = useRef(null);

  const loadChat = useCallback(async (id) => {
    const found = await call("chats.get", { id });
    if (!found) setMissing(true);
    else setChat(found);
    return found;
  }, []);

  useEffect(() => {
    setChat(null);
    setMissing(false);
    setReply(null);
    setQuestion(null);
    setError(null);
    stick.current = true;
    // An answer that arrives after the user moved to another chat belongs to the old one.
    let live = true;
    if (chatId) {
      loadChat(chatId).catch((problem) => live && setError(problem.message));
      // An answer may still be under way, or waiting for a yes, from before this screen was opened.
      call("chat.state", { chatId }).then((now) => {
        if (!live) return;
        if (now.running) setReply((have) => have || { text: "", thinking: "", activity: [] });
        if (now.question) setQuestion(now.question);
      }, () => {});
    }
    input.current?.focus();
    return () => {
      live = false;
    };
  }, [chatId, loadChat]);

  useEffect(
    () =>
      onChatEvent((event) => {
        if (event.chatId !== chatId) return;
        if (event.type === "chat.delta") {
          setReply((now) => ({ ...now, text: (now?.text || "") + event.text, thinking: (now?.thinking || "") + event.thinking }));
        }
        if (event.type === "chat.activity") {
          // A finished step replaces its own "in progress" line.
          setReply((now) => {
            const list = now?.activity || [];
            const open = list.length && list[list.length - 1].pending ? list.slice(0, -1) : list;
            return { text: "", thinking: "", ...now, activity: [...open, event.activity] };
          });
        }
        if (event.type === "chat.ask") setQuestion(event);
        if (event.type === "chat.done" || event.type === "chat.error") {
          setQuestion(null);
          loadChat(chatId)
            .catch(() => {})
            .finally(() => setReply(null));
          refreshChats();
          if (event.type === "chat.error") setError(event.message);
        }
      }),
    [chatId, onChatEvent, loadChat, refreshChats]
  );

  // Follow the answer as it is written, unless the reader scrolled up.
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box && stick.current) box.scrollTop = box.scrollHeight;
  }, [chat, reply, question]);
  const onScroll = () => {
    const box = scroller.current;
    stick.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  };

  const send = useCallback(
    async (text, id = chatId) => {
      const content = text.trim();
      if (!content || reply) return;
      setError(null);
      stick.current = true;
      setReply({ text: "", thinking: "" });
      try {
        const result = await call("chat.send", { chatId: id, text: content });
        setChat(result.chat);
        setDraft("");
        refreshChats();
      } catch (problem) {
        setReply(null);
        setError(problem.message);
      }
    },
    [chatId, reply, refreshChats]
  );

  // A first message typed on the empty screen creates its chat, then is sent
  // once that chat has opened.
  useEffect(() => {
    if (chatId && chat && pendingFirst.current && chat.id === chatId) {
      const text = pendingFirst.current;
      pendingFirst.current = null;
      send(text, chatId);
    }
  }, [chatId, chat, send]);

  const submit = async (event) => {
    event?.preventDefault();
    if (!draft.trim() || reply || engine.state !== "ready") return;
    if (!chatId) {
      pendingFirst.current = draft;
      try {
        const created = await call("chats.create", { mode: "chat" });
        await refreshChats();
        setDraft("");
        go(`/chat/${created.id}`);
      } catch (problem) {
        pendingFirst.current = null;
        setError(problem.message);
      }
      return;
    }
    send(draft);
  };

  const onKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) submit(event);
  };

  useLayoutEffect(() => {
    const box = input.current;
    if (!box) return;
    box.style.blockSize = "auto";
    // One spare pixel keeps a scrollbar from showing on a single line.
    box.style.blockSize = `${Math.min(box.scrollHeight + 1, 200)}px`;
    box.style.overflowY = box.scrollHeight > 200 ? "auto" : "hidden";
  }, [draft]);

  const messages = chat?.messages || [];
  const ready = engine.state === "ready";
  const empty = !messages.length && !reply;

  return (
    <main className="chat">
      <div className="chat__scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat__column">
          {missing ? (
            <div className="chat__empty">
              <h1>That chat is gone</h1>
              <p>It may have been deleted.</p>
              <button type="button" className="btn btn--primary" onClick={newChat}>Start a new chat</button>
            </div>
          ) : chatId && !chat && !error ? (
            <div aria-busy="true" aria-label="Opening chat">
              <div className="skeleton skeleton--bubble" />
              <div className="skeleton skeleton--text" />
              <div className="skeleton skeleton--text" style={{ "--w": "70%" }} />
            </div>
          ) : empty ? (
            <div className="chat__empty">
              <h1>Ask anything</h1>
              <p>It runs on this computer, so there is no limit. It can look things up on the web when the globe is on.</p>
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
              {messages.map((message, index) => (
                <li key={index} className="message" data-role={message.role}>
                  <span className="visually-hidden sr-only">{message.role === "user" ? "You" : "COID AI"}</span>
                  {message.role === "user" ? <p className="message__text">{message.content}</p> : <Markdown text={message.content} />}
                  <Sources sources={message.sources} />
                  {message.stopped && <p className="message__meta">Stopped</p>}
                </li>
              ))}
              {reply && (
                <li className="message" data-role="assistant" aria-live="polite" aria-busy="true">
                  <span className="visually-hidden sr-only">COID AI</span>
                  {reply.activity?.length > 0 && (
                    <ol className="steps__list activity">
                      {reply.activity.map((activity, index) => (
                        <li key={index} data-ok={activity.failed ? "false" : "true"}>{describeActivity(activity)}</li>
                      ))}
                    </ol>
                  )}
                  {reply.thinking && !reply.text && (
                    <details className="thinking">
                      <summary>Thinking</summary>
                      <p>{reply.thinking}</p>
                    </details>
                  )}
                  {reply.text ? <Markdown text={reply.text} /> : !reply.thinking && <span className="typing" role="status" aria-label="Writing" />}
                </li>
              )}
            </ol>
          )}
          {question && (
            <div className="notice notice--row" role="group" aria-live="assertive" aria-label="Permission needed">
              <span>
                Let it use <strong>{question.connector}</strong> to run <strong>{question.tool}</strong>?
                {question.args && Object.keys(question.args).length > 0 && <code className="ask__args">{JSON.stringify(question.args, null, 1)}</code>}
              </span>
              <button type="button" className="btn btn--primary btn--small" onClick={() => answer(true)}>Allow</button>
              <button type="button" className="btn btn--quiet btn--small" onClick={() => answer(false)}>Don't allow</button>
            </div>
          )}
          {error && (
            <p className="notice" role="alert">{error}</p>
          )}
        </div>
      </div>

      <div className="composer">
        <div className="chat__column">
          <EngineNotice engine={engine} models={models} slow={slow} />
          <form className="composer__box" onSubmit={submit}>
            <button type="button" className="icon-btn composer__web" aria-pressed={web} aria-label="Web search" title={web ? "Web search is on. Your search words and the pages it opens go to the web." : "Web search is off."} onClick={toggleWeb}>
              <Globe size={18} aria-hidden="true" />
            </button>
            <label className="visually-hidden sr-only" htmlFor="message">Message</label>
            <textarea
              id="message"
              ref={input}
              rows={1}
              value={draft}
              placeholder={ready ? "Write a message" : "Waiting for the model"}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
            {reply ? (
              <button type="button" className="btn btn--quiet composer__send" onClick={() => call("chat.stop", { chatId }).catch((problem) => setError(problem.message))}>
                <Square size={14} aria-hidden="true" /> Stop
              </button>
            ) : (
              <button type="submit" className="btn btn--primary composer__send" disabled={!draft.trim() || !ready}>
                <ArrowUp size={16} aria-hidden="true" /> Send
              </button>
            )}
          </form>
          <p className="composer__hint">{web ? "Web search is on: your search words and the pages it opens go to the web." : "Web search is off. In a chat, only connectors you turned on can reach the internet."} Answers can be wrong.</p>
        </div>
      </div>
    </main>
  );
}
