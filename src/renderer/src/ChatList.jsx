import React, { useState } from "react";
import { Trash2 } from "lucide-react";
import { call } from "./api.js";
import { go } from "./useRoute.js";

const DAY = 86_400_000;
function when(time) {
  const days = Math.floor((Date.now() - time) / DAY);
  if (days < 1) return "Today";
  if (days < 2) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export default function ChatList({ chats, currentId, refresh }) {
  const [confirming, setConfirming] = useState(null);

  if (!chats) {
    return (
      <div className="chatlist" aria-busy="true" aria-label="Loading chats">
        {[72, 54, 63].map((width) => (
          <div key={width} className="skeleton" style={{ "--w": `${width}%` }} />
        ))}
      </div>
    );
  }
  if (!chats.length) {
    return <p className="side__empty">No chats yet. Start one and it is saved here, on this computer.</p>;
  }

  const remove = async (id) => {
    try {
      await call("chats.remove", { id });
      if (id === currentId) go("/chat");
    } catch {
      // The chat stays in the list, which shows it was not removed.
    }
    setConfirming(null);
    await refresh().catch(() => {});
  };

  return (
    <ul className="chatlist">
      {chats.map((chat) => (
        <li key={chat.id} className="chatlist__item" data-current={chat.id === currentId}>
          {confirming === chat.id ? (
            <div className="chatlist__confirm" role="group" aria-label={`Delete ${chat.title}?`}>
              <span>Delete this chat?</span>
              <button type="button" className="btn btn--danger btn--small" onClick={() => remove(chat.id)}>Delete</button>
              <button type="button" className="btn btn--quiet btn--small" onClick={() => setConfirming(null)}>Keep</button>
            </div>
          ) : (
            <>
              <a href={`#/chat/${chat.id}`} aria-current={chat.id === currentId ? "page" : undefined}>
                <span className="chatlist__title">{chat.title}</span>
                <span className="chatlist__when">{when(chat.updatedAt)}</span>
              </a>
              <button type="button" className="icon-btn chatlist__delete" aria-label={`Delete ${chat.title}`} onClick={() => setConfirming(chat.id)}>
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
