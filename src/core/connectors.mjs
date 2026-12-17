// Connectors: other programs and services that give the assistant extra
// tools, through the Model Context Protocol (MCP). This file is the app's MCP
// client.
//
// A connector is either a program started on this computer ("command") or a
// service reached over the internet ("url"). It can be added by filling in a
// form or by pasting the setup that connector instructions give
// ({ "mcpServers": { ... } }). Online services may ask the user to sign in:
// the browser opens, and the answer comes back to a short-lived listener on
// this computer. Nothing is connected that the user did not add, and by
// default the app asks before every use of a connector's tool.

import http from "node:http";
import net from "node:net";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { LIBRARY, findLibraryEntry } from "./connectorLibrary.mjs";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

export class ConnectorError extends Error {}
class NeedsSignIn extends Error {}
class SignInFailed extends ConnectorError {}

const CONNECT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const RESULT_CHARS = 4000;
// A small model cannot hold many tool descriptions at once.
export const MAX_TOOLS = 16;
// ...nor very long ones: the descriptions offered together stay under this size.
export const TOOL_CHARS = 9000;

/** Splits a command line into the program and its arguments, honouring quotes. */
export function splitCommand(line) {
  const parts = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = pattern.exec(String(line || "")))) parts.push(match[1] ?? match[2] ?? match[3]);
  return parts;
}

const quote = (part) => (/[\s"]/.test(part) ? `"${part}"` : part);

/** Reads "NAME=value" lines into an object. */
export function parseEnv(text) {
  const env = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const at = trimmed.indexOf("=");
    if (at < 1) throw new ConnectorError(`"${trimmed.slice(0, 30)}" is not in the form NAME=value.`);
    const name = trimmed.slice(0, at).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new ConnectorError(`"${name}" is not a valid setting name.`);
    env[name] = trimmed.slice(at + 1).trim();
  }
  return env;
}

/** Reads "Name: value" (or "Name=value") lines into request headers. */
export function parseHeaders(text) {
  const headers = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const at = trimmed.search(/[:=]/);
    const name = at < 1 ? "" : trimmed.slice(0, at).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new ConnectorError(`"${trimmed.slice(0, 30)}" is not in the form Name: value.`);
    headers[name] = trimmed.slice(at + 1).trim();
  }
  return headers;
}

const textMap = (value, what) => {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new ConnectorError(`The ${what} must be a list of names and values.`);
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, String(entry)]));
};

/**
 * Reads the setup text that connector instructions give, in the common shapes:
 * { "mcpServers": { name: {...} } }, { "servers": {...} }, { name: {...} },
 * one bare entry, or only the inside ("name": {...}).
 */
export function readSetup(text) {
  const raw = String(text || "").trim();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    try {
      data = JSON.parse(`{${raw.replace(/,\s*$/, "")}}`);
    } catch {
      throw new ConnectorError("That is not a setup this app can read. Paste the JSON block from the connector's instructions.");
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ConnectorError("That setup does not describe a connector.");
  const isEntry = (value) => value && typeof value === "object" && (typeof value.command === "string" || typeof value.url === "string" || typeof value.serverUrl === "string");
  const one = (name, entry) =>
    typeof entry.command === "string"
      ? { name, kind: "command", program: entry.command, args: Array.isArray(entry.args) ? entry.args.map(String) : [], env: textMap(entry.env, "settings") }
      : { name, kind: "url", url: entry.url || entry.serverUrl, headers: textMap(entry.headers, "headers") };
  if (isEntry(data)) return [one(String(data.name || "Connector"), data)];
  const group = data.mcpServers || data.servers || data.mcp?.servers || data;
  const found = Object.entries(group && typeof group === "object" ? group : {}).filter(([, value]) => isEntry(value));
  if (!found.length) throw new ConnectorError("That setup does not describe a connector: it needs a command or a web address.");
  return found.map(([name, entry]) => one(name, entry));
}

function validate(input) {
  const clean = { name: String(input.name || "").trim().slice(0, 40), kind: input.kind, ask: input.ask !== false, env: {}, headers: {} };
  if (!clean.name) throw new ConnectorError("Give the connector a name.");
  if (input.kind === "command") {
    const parts = typeof input.program === "string" ? [input.program.trim(), ...(input.args || [])] : splitCommand(input.command);
    if (!parts[0]) throw new ConnectorError("Enter the command that starts the connector.");
    [clean.program, ...clean.args] = parts;
    clean.env = typeof input.env === "string" ? parseEnv(input.env) : textMap(input.env, "settings");
  } else if (input.kind === "url") {
    let parsed;
    try {
      parsed = new URL(String(input.url || "").trim());
    } catch {
      throw new ConnectorError("Enter the connector's web address, starting with https://");
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) throw new ConnectorError("A connector address must start with https:// (http:// is only allowed for this computer).");
    if (parsed.username || parsed.password) throw new ConnectorError("Do not put a name or password in the address.");
    clean.url = parsed.href;
    clean.headers = typeof input.headers === "string" ? parseHeaders(input.headers) : textMap(input.headers, "headers");
  } else throw new ConnectorError("Choose what kind of connector this is.");
  return clean;
}

/** A readable name from an address: https://mcp.notion.com/mcp -> "Notion". */
export function nameFromAddress(address) {
  try {
    const host = new URL(address).hostname;
    if (/^[\d.]+$|:/.test(host)) return "Connector"; // a bare number address has no name in it
    const labels = host.split(".").filter((label) => !["www", "mcp", "api", "app"].includes(label));
    const word = (labels.length > 1 ? labels[labels.length - 2] : labels[0]) || "Connector";
    return word[0].toUpperCase() + word.slice(1);
  } catch {
    return "Connector";
  }
}

const toolKey = (connectorId, toolName) => `c${connectorId.slice(0, 6)}__${toolName}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// A desktop app started from the dock or launcher on Mac and Linux does not
// get the PATH of the user's terminal, so "npx" or "uvx" would not be found.
let shellPath;
function userPath() {
  if (process.platform === "win32") return Promise.resolve({});
  shellPath ||= new Promise((resolve) => {
    execFile(process.env.SHELL || "/bin/sh", ["-ilc", 'printf "__COID__%s__COID__" "$PATH"'], { timeout: 4000 }, (_error, stdout) => {
      const found = /__COID__(.*?)__COID__/s.exec(String(stdout || ""))?.[1];
      resolve(found ? { PATH: found } : {});
    });
  });
  return shellPath;
}

const SIGNED_IN_PAGE = (ok) =>
  `<!doctype html><meta charset="utf-8"><title>COID AI</title><body style="font:16px system-ui;margin:15vh auto;max-width:28rem;padding:0 1rem;color:#111"><h1 style="font-size:1.4rem">${ok ? "You are signed in" : "Sign-in did not work"}</h1><p>${ok ? "You can close this tab and go back to COID AI." : "Go back to COID AI and try again."}</p></body>`;

/**
 * @param file         where the list of connectors is saved
 * @param secrets      { seal(text) -> text, open(text) -> text } to keep keys and sign-ins unreadable on disk
 * @param onChange     called when a connector's state changes, for the screen
 * @param openExternal opens an address in the user's browser, for sign-in
 */
export function createConnectors({
  file,
  secrets = { seal: (t) => t, open: (t) => t },
  onChange = () => {},
  openExternal = async () => {
    throw new ConnectorError("This connector needs a sign-in in the browser, which is not available here.");
  },
  pickFolder = async () => null,
  memoryFile = null,
  clientInfo = { name: "coid-ai", version: "0.1.0" },
}) {
  let configs = []; // { id, name, kind, program, args | url, ask, enabled, off: [tool names], secret (sealed), auth (sealed) }
  const live = new Map(); // id -> { state, error, tools, client, cancel }

  const unseal = (text) => {
    try {
      return text ? JSON.parse(secrets.open(text)) : {};
    } catch {
      return {};
    }
  };
  const save = () => writeFile(file, JSON.stringify(configs, null, 1));
  const find = (id) => {
    const config = configs.find((c) => c.id === id);
    if (!config) throw new ConnectorError("That connector does not exist.");
    return config;
  };

  function describe(config) {
    const entry = live.get(config.id) || { state: "off", tools: [] };
    const used = new Set(tools().filter((tool) => tool.connector.id === config.id).map((tool) => tool.connector.tool));
    const secret = unseal(config.secret);
    return {
      id: config.id, name: config.name, kind: config.kind, url: config.url, ask: config.ask, enabled: config.enabled,
      command: config.kind === "command" ? [config.program, ...(config.args || [])].map(quote).join(" ") : undefined,
      settingNames: [...Object.keys(secret.env || {}), ...Object.keys(secret.headers || {})],
      signedIn: Boolean(unseal(config.auth).tokens),
      library: config.library || LIBRARY.find((entry) => entry.kind === "url" && config.kind === "url" && new URL(entry.url).href === config.url)?.id || null,
      state: entry.state, error: entry.error || null,
      tools: (entry.tools || []).map((tool) => ({ name: tool.name, description: tool.description, on: !(config.off || []).includes(tool.name), used: used.has(tool.name) })),
    };
  }
  const list = () => configs.map(describe);

  async function load() {
    try {
      const saved = JSON.parse(await readFile(file, "utf8"));
      if (Array.isArray(saved)) configs = saved;
    } catch {
      configs = [];
    }
    // Connect in the background: a slow or broken connector must not hold up
    // the app. No browser is opened here; a connector that needs a sign-in waits.
    for (const config of configs) if (config.enabled) connect(config.id).catch(() => {});
  }

  async function disconnect(id) {
    const entry = live.get(id);
    live.delete(id);
    entry?.cancel?.();
    await entry?.client?.close().catch(() => {});
  }

  /** Waits on this computer for the browser to come back from the sign-in page. */
  function waitForCode(port, expectedState, entry) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((request, response) => {
        const url = new URL(request.url, `http://127.0.0.1:${port}`);
        if (url.pathname !== "/callback") {
          response.writeHead(404).end();
          return;
        }
        // A request without this sign-in's own code word is not from the sign-in page: keep waiting.
        if (url.searchParams.get("state") !== expectedState) {
          response.writeHead(400).end();
          return;
        }
        const code = url.searchParams.get("code");
        const ok = Boolean(code);
        response.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(SIGNED_IN_PAGE(ok));
        finish(ok ? null : new SignInFailed(url.searchParams.get("error") === "access_denied" ? "The sign-in was refused." : "The sign-in did not work. Try again."), code);
      });
      const timer = setTimeout(() => finish(new SignInFailed("The sign-in was not finished in time.")), SIGN_IN_TIMEOUT_MS);
      function finish(error, code) {
        clearTimeout(timer);
        entry.cancel = null;
        server.close();
        server.closeAllConnections?.();
        if (error) reject(error);
        else resolve(code);
      }
      entry.cancel = () => finish(new SignInFailed("The sign-in was cancelled."));
      server.once("error", () => finish(new SignInFailed("The sign-in could not start on this computer. Try again.")));
      server.listen(port, "127.0.0.1");
    });
  }

  /** What the MCP library needs to sign in to an online connector and remember it. */
  function signInHelper(config, entry, auth, interactive) {
    const persist = () => {
      config.auth = secrets.seal(JSON.stringify(auth));
      return save();
    };
    const stateValue = randomUUID();
    const helper = {
      pending: null,
      get redirectUrl() {
        return `http://127.0.0.1:${auth.port}/callback`;
      },
      get clientMetadata() {
        return { client_name: "COID AI", redirect_uris: [helper.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
      },
      state: () => stateValue,
      clientInformation: () => auth.client,
      saveClientInformation: (info) => ((auth.client = info), persist()),
      tokens: () => auth.tokens,
      saveTokens: (tokens) => ((auth.tokens = tokens), persist()),
      saveCodeVerifier: (verifier) => void (auth.verifier = verifier),
      codeVerifier: () => auth.verifier,
      invalidateCredentials: (scope) => {
        if (scope === "all" || scope === "client") delete auth.client;
        if (scope === "all" || scope === "tokens") delete auth.tokens;
        if (scope === "all" || scope === "verifier") delete auth.verifier;
        return persist();
      },
      async redirectToAuthorization(address) {
        if (!interactive) return; // the screen shows "Sign in" instead
        const local = ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname);
        if (address.protocol !== "https:" && !(address.protocol === "http:" && local)) throw new SignInFailed("The sign-in page's address was not safe to open.");
        helper.pending = waitForCode(auth.port, stateValue, entry);
        helper.pending.catch(() => {});
        entry.state = "waiting";
        onChange();
        entry.onWaiting?.();
        await openExternal(address.href);
      },
    };
    return helper;
  }

  const newClient = () => new Client(clientInfo, { capabilities: {} });

  async function openCommand(config) {
    const client = newClient();
    const transport = new StdioClientTransport({
      command: config.program,
      args: config.args || [],
      env: { ...getDefaultEnvironment(), ...(await userPath()), ...(unseal(config.secret).env || {}) },
      stderr: "ignore",
    });
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async function openOnline(config, entry, interactive) {
    const auth = unseal(config.auth);
    auth.port ||= await freePort();
    const helper = signInHelper(config, entry, auth, interactive);
    const headers = unseal(config.secret).headers || {};
    const attempt = async (Transport) => {
      const make = () => new Transport(new URL(config.url), { authProvider: helper, requestInit: { headers } });
      let transport = make();
      let client = newClient();
      try {
        await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
        return client;
      } catch (error) {
        await client.close().catch(() => {});
        if (!(error instanceof UnauthorizedError)) throw error;
        if (!helper.pending) throw new NeedsSignIn();
        try {
          const code = await helper.pending;
          await transport.finishAuth(code);
          transport = make();
          client = newClient();
          await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
          return client;
        } catch (problem) {
          await client.close().catch(() => {});
          throw problem instanceof SignInFailed ? problem : new SignInFailed(friendly(problem, config));
        }
      }
    };
    try {
      return await attempt(StreamableHTTPClientTransport);
    } catch (error) {
      if (error instanceof NeedsSignIn || error instanceof SignInFailed || live.get(config.id) !== entry) throw error;
      // Older services speak the earlier ("SSE") form of the standard.
      try {
        return await attempt(SSEClientTransport);
      } catch (second) {
        throw second instanceof NeedsSignIn || second instanceof SignInFailed ? second : error;
      }
    }
  }

  async function readTools(client) {
    const found = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_TIMEOUT_MS });
      found.push(...(page.tools || []));
      cursor = page.nextCursor;
    } while (cursor && found.length < 200);
    return found.map((tool) => ({ name: tool.name, description: String(tool.description || tool.title || "").replace(/\s+/g, " ").trim().slice(0, 300), inputSchema: tool.inputSchema || { type: "object", properties: {} } }));
  }

  /**
   * Connects one connector. With `interactive` the browser may open for a
   * sign-in; the returned promise then settles as soon as the app is waiting
   * for the browser, and the connection finishes in the background.
   */
  function connect(id, { interactive = false } = {}) {
    const config = find(id);
    const entry = { state: "connecting", tools: [], client: null, cancel: null };
    const waiting = new Promise((resolve) => (entry.onWaiting = resolve));
    const done = (async () => {
      await disconnect(id);
      live.set(id, entry);
      onChange();
      try {
        const client = config.kind === "command" ? await openCommand(config) : await openOnline(config, entry, interactive);
        if (live.get(id) !== entry) {
          await client.close().catch(() => {}); // removed or restarted meanwhile
          return;
        }
        entry.client = client;
        entry.tools = await readTools(client);
        entry.state = "ready";
        entry.error = null;
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          if (live.get(id) !== entry) return;
          entry.tools = await readTools(client).catch(() => entry.tools);
          onChange();
        });
        client.onclose = () => {
          if (live.get(id) !== entry) return;
          entry.state = "error";
          entry.error = "The connector stopped.";
          entry.tools = [];
          entry.client = null;
          onChange();
        };
      } catch (error) {
        if (live.get(id) !== entry) return;
        await entry.client?.close().catch(() => {});
        entry.client = null;
        entry.tools = [];
        if (error instanceof NeedsSignIn) entry.state = "signin";
        else {
          entry.state = "error";
          entry.error = friendly(error, config);
        }
      }
      onChange();
    })();
    done.catch(() => {});
    return Promise.race([done, waiting]);
  }

  function friendly(error, config) {
    if (error instanceof ConnectorError) return error.message;
    const message = String(error?.message || error);
    if (/ENOENT/.test(message)) {
      if (/^(npx|node|npm)(\.cmd|\.exe)?$/i.test(config.program || "")) return "This connector needs Node.js on this computer. Install it from nodejs.org, then try again.";
      if (/^(uvx|uv|python3?)(\.exe)?$/i.test(config.program || "")) return "This connector needs Python's uv tool on this computer. Install it, then try again.";
      return `The program "${config.program}" was not found on this computer.`;
    }
    if (/timed out|timeout/i.test(message)) return "The connector did not answer in time.";
    if (/Connection closed/i.test(message)) return "The connector could not be started, or stopped at once. Check the command.";
    if (/401|403|unauthori|invalid_token/i.test(message)) return "The service refused the connection. It may need a key or sign-in.";
    if (/404|405|Not Found|Method Not Allowed|<!doctype|<html/i.test(message)) return "No connector was found at that address. Check the address.";
    if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)) return "The service could not be reached.";
    return message.split("\n")[0].slice(0, 200);
  }

  /** The tools to offer the model: from every connector that is on and ready. */
  function tools() {
    const out = [];
    let size = 0;
    for (const config of configs) {
      if (!config.enabled) continue;
      const entry = live.get(config.id);
      if (entry?.state !== "ready") continue;
      for (const tool of entry.tools) {
        if ((config.off || []).includes(tool.name)) continue;
        if (out.length >= MAX_TOOLS) return out;
        size += tool.description.length + JSON.stringify(tool.inputSchema).length;
        if (size > TOOL_CHARS && out.length) return out;
        out.push({
          name: toolKey(config.id, tool.name),
          description: `[${config.name}] ${tool.description}`.slice(0, 260),
          parameters: tool.inputSchema,
          connector: { id: config.id, name: config.name, tool: tool.name, ask: config.ask },
        });
      }
    }
    return out;
  }

  /** Runs one connector tool and returns its result as text for the model. */
  async function callTool(offered, args, signal) {
    const entry = live.get(offered.connector.id);
    if (entry?.state !== "ready") return { content: `Error: the ${offered.connector.name} connector is not connected.`, failed: "not connected" };
    try {
      const result = await entry.client.callTool({ name: offered.connector.tool, arguments: args || {} }, undefined, { timeout: CALL_TIMEOUT_MS, signal });
      const text = (result.content || [])
        .map((part) => (part.type === "text" ? part.text : part.type === "resource" && part.resource?.text ? part.resource.text : part.type === "resource_link" ? `${part.name || "link"}: ${part.uri}` : `[${part.type}]`))
        .join("\n")
        .trim();
      const body = (text || (result.structuredContent ? JSON.stringify(result.structuredContent) : "(no result)")).slice(0, RESULT_CHARS);
      return result.isError ? { content: `Error: ${body}`, failed: body.slice(0, 160) } : { content: body };
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = friendly(error, {});
      return { content: `Error: ${reason}`, failed: reason };
    }
  }

  async function add(input, interactive) {
    const clean = validate(input);
    let name = clean.name;
    for (let n = 2; configs.some((c) => c.name.toLowerCase() === name.toLowerCase()); n++) name = `${clean.name} ${n}`;
    const config = {
      id: randomUUID(), name, kind: clean.kind, program: clean.program, args: clean.args, url: clean.url, ask: clean.ask, enabled: true, off: [],
      secret: secrets.seal(JSON.stringify({ env: clean.env, headers: clean.headers })),
      ...(input.library ? { library: input.library } : {}),
    };
    configs = [...configs, config];
    await save();
    await connect(config.id, { interactive });
  }
  const sameAs = (entry) => (config) => (entry.kind === "url" ? config.url === new URL(entry.url).href : config.library === entry.id);

  const methods = {
    "connectors.list": async () => list(),
    // The library of well-known connectors, with which ones are already added.
    "connectors.library": async () => LIBRARY.map(({ id, name, about, group, signIn }) => ({ id, name, about, group, signIn, added: configs.some(sameAs(findLibraryEntry(id))) })),
    "connectors.addFromLibrary": async ({ id }) => {
      const entry = findLibraryEntry(id);
      if (!entry) throw new ConnectorError("That connector is not in the library.");
      if (configs.some(sameAs(entry))) return list();
      const args = [...(entry.args || [])];
      const env = {};
      if (entry.needsFolder) {
        const folder = await pickFolder();
        if (!folder) return list(); // the user closed the folder picker
        args.push(folder);
      }
      if (entry.id === "memory" && memoryFile) env.MEMORY_FILE_PATH = memoryFile;
      await add({ name: entry.name, kind: entry.kind, program: entry.program, args, env, url: entry.url, library: entry.id }, true);
      return list();
    },
    // The one box on the screen: a web address, a pasted JSON setup, or (for
    // people who know it) the command that starts a connector.
    "connectors.addAny": async ({ text, name, ask } = {}) => {
      const raw = String(text || "").trim();
      const given = String(name || "").trim();
      if (!raw) throw new ConnectorError("Paste the connector's address first.");
      if (/^[{[]|^"[^"]+"\s*:/.test(raw)) {
        const found = readSetup(raw).map((entry) => validate({ ...entry, ask, ...(given ? { name: given } : {}) }));
        for (const entry of found) await add(entry, found.length === 1);
      } else if (!/\s/.test(raw) && (/^https?:\/\//i.test(raw) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(raw))) {
        const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        await add({ name: given || nameFromAddress(url), kind: "url", url, ask }, true);
      } else {
        const parts = splitCommand(raw);
        await add({ name: given || (parts.find((part, at) => at > 0 && !part.startsWith("-")) || parts[0] || "").split(/[\\/]/).pop().slice(0, 40), kind: "command", command: raw, ask }, true);
      }
      return list();
    },
    "connectors.add": async (input) => {
      await add(input || {}, true);
      return list();
    },
    // Adds every connector in a pasted setup. The browser opens for a sign-in
    // only when there is a single one; others show a "Sign in" button.
    "connectors.import": async ({ json, ask } = {}) => {
      const found = readSetup(json).map((entry) => validate({ ...entry, ask }));
      for (const entry of found) await add(entry, found.length === 1);
      return list();
    },
    "connectors.update": async ({ id, enabled, ask, tool, on }) => {
      const config = find(id);
      if (typeof ask === "boolean") config.ask = ask;
      if (typeof tool === "string" && typeof on === "boolean") config.off = [...(config.off || []).filter((name) => name !== tool), ...(on ? [] : [tool])];
      if (typeof enabled === "boolean" && enabled !== config.enabled) {
        config.enabled = enabled;
        if (enabled) await connect(id);
        else await disconnect(id);
      }
      await save();
      onChange();
      return list();
    },
    "connectors.retry": async ({ id }) => {
      await connect(id, { interactive: true });
      return list();
    },
    "connectors.signout": async ({ id }) => {
      const config = find(id);
      await disconnect(id);
      delete config.auth;
      await save();
      if (config.enabled) await connect(id);
      onChange();
      return list();
    },
    "connectors.remove": async ({ id }) => {
      await disconnect(id);
      configs = configs.filter((c) => c.id !== id);
      await save();
      onChange();
      return list();
    },
  };

  async function close() {
    await Promise.all([...live.keys()].map(disconnect));
  }

  return { load, methods, tools, callTool, close };
}
