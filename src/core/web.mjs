// The two things chat can do on the internet: search the web, and read a
// page. Only the search words and the page address leave the computer; the
// conversation itself never does.
//
// Search uses DuckDuckGo's plain results page, which needs no account or key.
// Its layout can change; `parseResults` is the only part that knows it.

import { lookup } from "node:dns/promises";
import net from "node:net";

export class WebError extends Error {}

const AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_PAGE_BYTES = 1_500_000;
export const PAGE_CHARS = 5000;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#x2F": "/", mdash: "-", ndash: "-", hellip: "...", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', copy: "(c)", reg: "(R)" };
export const decodeEntities = (text) =>
  text.replace(/&(#x?[0-9a-f]+|[a-z]+[0-9]*);/gi, (whole, name) => {
    if (ENTITIES[name] !== undefined) return ENTITIES[name];
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : /^#/.test(name) ? Number(name.slice(1)) : NaN;
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
  });
const stripTags = (html) => decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

/** Pulls { title, url, snippet } out of a DuckDuckGo results page. */
export function parseResults(html, limit = 5) {
  const results = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/).slice(1);
  for (const block of blocks) {
    if (results.length >= limit) break;
    if (/result--ad\b/.test(block.slice(0, 200))) continue;
    const link = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block) || /<a[^>]+href="([^"]+)"[^>]+class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!link) continue;
    let url = decodeEntities(link[1]);
    // Results are wrapped in a redirect that carries the real address.
    const wrapped = /[?&]uddg=([^&]+)/.exec(url);
    if (wrapped) url = decodeURIComponent(wrapped[1]);
    if (url.startsWith("//")) url = `https:${url}`;
    if (!/^https?:\/\//i.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue;
    const snippet = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div)>/.exec(block);
    results.push({ title: stripTags(link[2]).slice(0, 140), url, snippet: snippet ? stripTags(snippet[1]).slice(0, 300) : "" });
  }
  return results;
}

/** The readable text of a web page: no scripts, menus or markup. */
export function pageText(html) {
  const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "");
  let body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|nav|header|footer|form|iframe|template|aside)\b[\s\S]*?<\/\1>/gi, " ");
  // Prefer the page's main part when it marks one.
  const main = /<(main|article)\b[\s\S]*?<\/\1>/i.exec(body);
  if (main && main[0].length > 600) body = main[0];
  const text = decodeEntities(
    body
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section)\b[^>]*>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<[^>]*>/g, " ")
  )
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

// Addresses on this computer or the local network are never fetched: a web
// page must not be able to make the app read the user's router or own services.
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:") && net.isIPv4(lower.slice(7))) return isPrivateAddress(lower.slice(7));
  // An IPv4 address written inside an IPv6 one, in the form a parsed address uses.
  const inner = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (inner) {
    const hi = parseInt(inner[1], 16);
    const lo = parseInt(inner[2], 16);
    return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (/^(64:ff9b:|2002:)/.test(lower)) return true;
  return lower === "::" || lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

async function checkAddress(address, resolve) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new WebError("That is not a web address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebError("Only http and https addresses can be opened.");
  if (url.username || url.password) throw new WebError("Addresses with a name and password in them are not opened.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new WebError("Addresses on this computer or network are not opened.");
  let addresses;
  try {
    addresses = net.isIP(host) ? [{ address: host }] : await resolve(host, { all: true });
  } catch {
    throw new WebError(`The site ${host} could not be found.`);
  }
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) throw new WebError("Addresses on this computer or network are not opened.");
  return url;
}

/** The start of an answer as text: reading stops once `limit` bytes have come in. */
export async function readLimited(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= limit) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createWeb({ fetchImpl = fetch, resolve = lookup, timeoutMs = 15_000 } = {}) {
  /** Fetches a public page, checking every redirect on the way. */
  async function get(address, signal) {
    let url = await checkAddress(address, resolve);
    for (let hop = 0; hop < 5; hop++) {
      const stop = AbortSignal.timeout(timeoutMs);
      let response;
      try {
        response = await fetchImpl(url, { redirect: "manual", signal: signal ? AbortSignal.any([signal, stop]) : stop, headers: { "user-agent": AGENT, accept: "text/html,text/plain;q=0.9,*/*;q=0.5", "accept-language": "en" } });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new WebError(stop.aborted ? `${url.hostname} took too long to answer.` : `${url.hostname} could not be reached.`);
      }
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
        response.body?.cancel().catch(() => {});
        url = await checkAddress(new URL(response.headers.get("location"), url).href, resolve);
        continue;
      }
      if (!response.ok) throw new WebError(`${url.hostname} answered with an error (${response.status}).`);
      return { url, response };
    }
    throw new WebError("That address redirects too many times.");
  }

  // A page that stalls or drops half way is a failed look-up, not a failed answer.
  async function body(response, who, signal) {
    try {
      return await readLimited(response, MAX_PAGE_BYTES);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new WebError(`${who} took too long to answer.`);
    }
  }

  async function search(query, { signal, limit = 5 } = {}) {
    const words = String(query ?? "").trim().slice(0, 300);
    if (!words) throw new WebError("Search words are required.");
    const { response } = await get(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(words)}`, signal);
    const results = parseResults(await body(response, "The search", signal), limit);
    return { query: words, results };
  }

  async function read(address, { signal, maxChars = PAGE_CHARS } = {}) {
    const { url, response } = await get(String(address ?? "").trim(), signal);
    const type = response.headers.get("content-type") || "";
    if (type && !/text\/|json|xml/i.test(type)) throw new WebError("That address is not a page of text (it may be a file or a picture).");
    const raw = await body(response, url.hostname, signal);
    const { title, text } = /html/i.test(type) || /<html|<body|<p\b/i.test(raw.slice(0, 3000)) ? pageText(raw) : { title: "", text: raw.trim() };
    if (text.length < 40) throw new WebError("That page has no readable text (it may need a browser to load).");
    return { url: url.href, title: title.slice(0, 140) || url.hostname, text: text.slice(0, maxChars), truncated: text.length > maxChars };
  }

  return { search, read };
}

export const WEB_TOOLS = [
  {
    name: "web_search",
    description: "Search the web. Use it without being asked for anything that may have changed recently (latest versions, news, prices, results, current roles) and for any fact you do not know or are not sure of. Returns titles, addresses and short summaries.",
    parameters: { type: "object", properties: { query: { type: "string", description: "A few search words." } }, required: ["query"] },
  },
  {
    name: "read_page",
    description: "Open one web page and read its text. Use it on a search result when the short summary is not enough.",
    parameters: { type: "object", properties: { url: { type: "string", description: "The full address, starting with https://" } }, required: ["url"] },
  },
];

/** Runs one tool call from the model. Returns { content, activity, sources }. */
export async function runWebTool(web, call, signal) {
  const args = call.args || {};
  try {
    if (call.argsError) throw new WebError("The arguments were not valid JSON. Send the call again.");
    if (call.name === "web_search") {
      const { query, results } = await web.search(args.query, { signal });
      return {
        content: results.length ? results.map((r, i) => `${i + 1}. ${r.title}\n${r.url}\n${r.snippet}`).join("\n\n") : "No results. Try different words.",
        activity: { kind: "search", query, count: results.length },
        sources: results.map(({ title, url }) => ({ title, url })),
      };
    }
    if (call.name === "read_page") {
      const page = await web.read(args.url, { signal });
      return { content: `${page.title}\n${page.url}\n\n${page.text}${page.truncated ? "\n(the page continues)" : ""}`, activity: { kind: "read", url: page.url, title: page.title }, sources: [{ title: page.title, url: page.url }] };
    }
    throw new WebError(`There is no tool called "${call.name}".`);
  } catch (error) {
    if (!(error instanceof WebError)) throw error;
    return { content: `Error: ${error.message}`, activity: { kind: call.name === "read_page" ? "read" : "search", query: args.query, url: args.url, failed: error.message }, sources: [] };
  }
}
