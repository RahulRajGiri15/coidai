import { useEffect, useState } from "react";

// The screen and the open chat live in the address (#/chat/<id>, #/models),
// so Back works and a reload returns to the same place.
const read = () => {
  const [, screen = "", id = ""] = window.location.hash.split("/");
  return { screen: screen || "chat", id: id || null };
};

export const go = (path) => {
  if (window.location.hash !== `#${path}`) window.location.hash = path;
};

export function useRoute() {
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onChange = () => setRoute(read());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
