// How the screens talk to the app core. Inside the desktop window this goes
// through the preload doorway; in a browser preview it goes over HTTP to the
// development bridge. The screens never know which.

const desktop = typeof window !== "undefined" ? window.coid : null;

export async function call(method, params) {
  if (desktop) return desktop.call(method, params);
  const response = await fetch("/api/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const reply = await response.json();
  if (!reply.ok) throw new Error(reply.error);
  return reply.result;
}

export function subscribe(listener) {
  if (desktop) return desktop.on(listener);
  const source = new EventSource("/api/events");
  source.onmessage = (message) => listener(JSON.parse(message.data));
  return () => source.close();
}

export const gb = (bytes) => {
  const value = bytes / 1e9;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} GB`;
};
