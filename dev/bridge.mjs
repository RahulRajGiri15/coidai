// Development only: serves the app's screens to a normal browser and passes
// their requests to the core over HTTP, so the screens can be worked on and
// checked without opening the desktop window. Never shipped in the app.
//
//   node dev/bridge.mjs                 live screens + the real core
//   node dev/bridge.mjs --mock          live screens + canned data
//   node dev/bridge.mjs --mock --static out/renderer --port 4320   a frozen build

import http from "node:http";
import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const port = Number(value("port", process.env.PORT || 4318));
const staticDir = value("static", null);

const core = flag("mock")
  ? (await import("./mockCore.mjs")).createMockCore()
  : await (await import("../src/core/core.mjs")).createCore({ dataDir: path.join(os.homedir(), ".coid-ai-dev") });

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
const LOCAL = /^(localhost|127\.0\.0\.1)(:\d+)?$/;

let vite = null;
if (!staticDir) {
  const { createServer } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  vite = await createServer({ configFile: false, root: path.join(projectRoot, "src/renderer"), plugins: [react()], server: { middlewareMode: true, hmr: { port: port + 1 } }, appType: "spa" });
}

const server = http.createServer(async (req, res) => {
  // Only this computer may talk to the bridge.
  if (!LOCAL.test(req.headers.host || "")) {
    res.writeHead(403).end();
    return;
  }
  // A page from another site, open in the same browser, must not reach the core.
  const origin = req.headers.origin;
  let foreign = false;
  try {
    foreign = Boolean(origin) && !LOCAL.test(new URL(origin).host);
  } catch {
    foreign = true;
  }
  if (foreign || (req.method === "POST" && !/^application\/json/.test(req.headers["content-type"] || ""))) {
    res.writeHead(403).end();
    return;
  }
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/call" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let reply;
    try {
      const { method, params } = JSON.parse(body || "{}");
      reply = { ok: true, result: await core.call(String(method), params) };
    } catch (error) {
      reply = { ok: false, error: error?.message || "Something went wrong." };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    return;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": connected\n\n");
    const off = core.on((event) => res.write(`data: ${JSON.stringify(event)}\n\n`));
    req.on("close", off);
    return;
  }
  if (vite) {
    vite.middlewares(req, res);
    return;
  }
  const safe = path.normalize(url.pathname).replace(/^([/\\])+/, "");
  const file = path.join(staticDir, safe && path.extname(safe) ? safe : "index.html");
  if (!path.resolve(file).startsWith(path.resolve(staticDir))) {
    res.writeHead(403).end();
    return;
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" }).end(data);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

server.listen(port, "127.0.0.1", () => console.log(`COID AI screens: http://localhost:${port}  (${flag("mock") ? "canned data" : "real core"})`));
const stop = async () => {
  await core.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
