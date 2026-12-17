// Tests for chat's web tools. Nothing here goes to the real internet: pages
// and the model are stand-ins.

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

import { createWeb, parseResults, pageText, isPrivateAddress, decodeEntities, runWebTool, WebError } from "../src/core/web.mjs";
import { streamChat } from "../src/core/stream.mjs";
import { createCore, systemPrompt, pageKey, addressesIn } from "../src/core/core.mjs";
import { MODELS } from "../src/core/catalog.mjs";

const RESULTS = `
<div class="result results_links results_links_deep web-result ">
  <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa%3Fx%3D1&amp;rut=abc">First &amp; <b>best</b></a></h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa">A <b>short</b> summary&#x27;s text.</a>
</div>
<div class="result results_links result--ad "><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">An advert</a></div>
<div class="result results_links web-result "><h2><a class="result__a" href="https://example.net/b">Second</a></h2></div>
<div class="result"><a class="result__a" href="javascript:alert(1)">Bad</a></div>`;

test("search page: titles, real addresses and summaries are pulled out; adverts are not", () => {
  assert.deepEqual(parseResults(RESULTS), [
    { title: "First & best", url: "https://example.org/a?x=1", snippet: "A short summary's text." },
    { title: "Second", url: "https://example.net/b", snippet: "" },
  ]);
  assert.deepEqual(parseResults("<html>nothing here</html>"), []);
  assert.equal(parseResults(RESULTS, 1).length, 1);
});

test("page text: menus, scripts and markup are dropped", () => {
  const { title, text } = pageText(`<html><head><title>My &amp; page</title><style>p{}</style></head><body><nav>Home About</nav>
    <main><h1>Heading</h1><p>First   paragraph&nbsp;here.</p><script>track()</script><ul><li>One</li><li>Two</li></ul>${"<p>More text to make the main part long enough to count as the article.</p>".repeat(12)}</main><footer>Copyright</footer></body></html>`);
  assert.equal(title, "My & page");
  assert.match(text, /^Heading\nFirst paragraph here\.\n- One\n- Two/);
  assert.doesNotMatch(text, /Home About|track\(\)|Copyright|p\{\}/);
  assert.equal(decodeEntities("&lt;a&gt; &#65;&#x42; &unknown;"), "<a> AB &unknown;");
});

test("addresses on this computer or network are never opened", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.16.5.5", "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.equal(isPrivateAddress(ip), true, ip);
  // An address inside an IPv6 one, in the spelling a parsed web address uses.
  for (const ip of ["::ffff:7f00:1", "::ffff:c0a8:101", "::7f00:1", "64:ff9b::7f00:1", "2002:c0a8:101::1"]) assert.equal(isPrivateAddress(ip), true, ip);
  assert.equal(isPrivateAddress("::ffff:808:808"), false);
  for (const ip of ["8.8.8.8", "172.32.0.1", "93.184.216.34", "2606:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);

  let fetched = 0;
  const web = createWeb({ fetchImpl: async () => (fetched++, new Response("x")), resolve: async (host) => [{ address: host === "sneaky.example" ? "192.168.1.10" : "93.184.216.34" }] });
  for (const bad of ["http://localhost:3000/", "http://127.0.0.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]:8080/", "http://[::ffff:192.168.1.1]/", "http://192.168.1.1/admin", "http://sneaky.example/", "file:///etc/passwd", "ftp://example.org/", "http://user:pw@example.org/", "not an address", "http://printer.local/"]) {
    await assert.rejects(web.read(bad), WebError, bad);
  }
  assert.equal(fetched, 0);
});

test("reading: a redirect to a private address is refused; text is cut to size", async () => {
  const resolve = async (host) => [{ address: host === "inside.example" ? "10.0.0.5" : "93.184.216.34" }];
  const pages = {
    "https://example.org/go": new Response(null, { status: 302, headers: { location: "http://inside.example/secret" } }),
    "https://example.org/ok": new Response(null, { status: 301, headers: { location: "/final" } }),
    "https://example.org/final": new Response(`<html><title>Final</title><body><p>${"word ".repeat(3000)}</p></body></html>`, { headers: { "content-type": "text/html" } }),
    "https://example.org/pic": new Response("....", { headers: { "content-type": "image/png" } }),
    "https://example.org/empty": new Response("<html><body><script>app()</script></body></html>", { headers: { "content-type": "text/html" } }),
    "https://example.org/missing": new Response("no", { status: 404 }),
  };
  const web = createWeb({ resolve, fetchImpl: async (url) => pages[String(url)] });
  await assert.rejects(web.read("https://example.org/go"), /not opened/);
  const page = await web.read("https://example.org/ok");
  assert.equal(page.url, "https://example.org/final");
  assert.equal(page.title, "Final");
  assert.equal(page.text.length, 5000);
  assert.equal(page.truncated, true);
  await assert.rejects(web.read("https://example.org/pic"), /not a page of text/);
  await assert.rejects(web.read("https://example.org/empty"), /no readable text/);
  await assert.rejects(web.read("https://example.org/missing"), /error \(404\)/);
  const down = createWeb({ resolve, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(down.read("https://example.org/x"), /could not be reached/);
});

test("tools: results are worded for the model, and failures do not stop the chat", async () => {
  const web = { search: async (query) => ({ query, results: [{ title: "T", url: "https://e.org/", snippet: "S" }] }), read: async () => { throw new WebError("e.org took too long to answer."); } };
  const found = await runWebTool(web, { name: "web_search", args: { query: "cats" } });
  assert.equal(found.content, "1. T\nhttps://e.org/\nS");
  assert.deepEqual(found.activity, { kind: "search", query: "cats", count: 1 });
  const failed = await runWebTool(web, { name: "read_page", args: { url: "https://e.org/" } });
  assert.match(failed.content, /^Error: e\.org took too long/);
  assert.equal(failed.activity.failed, "e.org took too long to answer.");
  assert.match((await runWebTool(web, { name: "nope", args: {} })).content, /no tool called/);
  assert.match((await runWebTool(web, { name: "web_search", args: {}, argsError: "bad" })).content, /not valid JSON/);
});

const encoder = new TextEncoder();
const sse = (events) => new Response(new ReadableStream({ start(c) { events.forEach((e) => c.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`))); c.enqueue(encoder.encode("data: [DONE]\n\n")); c.close(); } }));
const callPieces = (name, args) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: "" } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 5) } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } }] },
];

test("stream: a tool call that arrives in pieces is put back together", async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = JSON.parse(init.body); return sse(callPieces("web_search", '{"query":"node lts"}')); };
  const pieces = [];
  for await (const piece of streamChat({ baseUrl: "http://x", messages: [], tools: [{ name: "web_search", description: "d", parameters: {} }], fetchImpl })) pieces.push(piece);
  assert.deepEqual(pieces.at(-1).toolCalls, [{ id: "call_1", name: "web_search", raw: '{"query":"node lts"}', args: { query: "node lts" } }]);
  assert.equal(sent.tools[0].function.name, "web_search");
  const broken = [];
  for await (const piece of streamChat({ baseUrl: "http://x", messages: [], fetchImpl: async () => sse(callPieces("web_search", '{"query": oops')) })) broken.push(piece);
  assert.ok(broken.at(-1).toolCalls[0].argsError);
});

async function chatCore({ modelTurns, web, settingsWeb }) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "coid-web-"));
  const model = MODELS[1];
  await mkdir(path.join(dataDir, "models"), { recursive: true });
  await writeFile(path.join(dataDir, "models", model.file), "stand-in");
  const sent = [];
  let turn = 0;
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return sse(modelTurns[Math.min(turn++, modelTurns.length - 1)]); };
  const makeRunner = ({ onStatus }) => { let current = null; return { async start({ modelPath }) { current = { modelPath, baseUrl: "http://127.0.0.1:1" }; onStatus({ state: "ready" }); return current; }, async stop() { current = null; }, get current() { return current; } }; };
  const core = await createCore({ dataDir, fetchImpl, makeRunner, web, hardware: { platform: "win32", arch: "x64", ramGb: 16, gpu: null } });
  if (settingsWeb === false) await core.call("settings.set", { web: false });
  await core.call("engine.start", { modelId: model.id });
  const events = [];
  core.on((e) => events.push(e));
  const ask = async (text) => {
    const chat = await core.call("chats.create");
    const done = new Promise((resolve) => { const off = core.on((e) => { if (e.type === "chat.done" || e.type === "chat.error") { off(); resolve(e); } }); });
    await core.call("chat.send", { chatId: chat.id, text });
    await done;
    return core.call("chats.get", { id: chat.id });
  };
  return { core, sent, events, ask, clean: async () => { await core.close(); await rm(dataDir, { recursive: true, force: true }); } };
}
const say = (text) => [{ choices: [{ delta: { content: text } }] }];

test("chat: the model searches, reads the results and answers with sources", async () => {
  const searched = [];
  const web = { search: async (query) => (searched.push(query), { query, results: [1, 2, 3, 4].map((n) => ({ title: `R${n}`, url: `https://site${n}.example/`, snippet: "s" })) }), read: async (url) => ({ url, title: "Page", text: "Version 26 is the newest.", truncated: false }) };
  const { sent, events, ask, clean } = await chatCore({ web, modelTurns: [callPieces("web_search", '{"query":"node lts"}'), callPieces("read_page", '{"url":"https://site2.example/"}'), say("It is version 26.")] });
  const chat = await ask("What is the newest Node?");
  assert.deepEqual(searched, ["node lts"]);
  const answer = chat.messages.at(-1);
  assert.equal(answer.content, "It is version 26.");
  // The top three search hits, with the page that was opened not listed twice.
  assert.deepEqual(answer.sources.map((s) => s.url), ["https://site1.example/", "https://site2.example/", "https://site3.example/"]);
  assert.match(sent[0].messages[0].content, /You can use the web/);
  assert.equal(sent[0].tools.length, 2);
  assert.deepEqual(sent[2].messages.slice(-4).map((m) => m.role), ["assistant", "tool", "assistant", "tool"]);
  assert.match(sent[2].messages.at(-1).content, /Version 26 is the newest/);
  assert.deepEqual(events.filter((e) => e.type === "chat.activity").map((e) => [e.activity.kind, Boolean(e.activity.pending)]), [["search", true], ["search", false], ["read", true], ["read", false]]);
  await clean();
});

test("chat: with the web switched off no tools are offered; a model that keeps searching is made to answer", async () => {
  const off = await chatCore({ settingsWeb: false, web: { search: async () => assert.fail("searched while off") }, modelTurns: [say("From memory.")] });
  const chat = await off.ask("Anything new?");
  assert.equal(chat.messages.at(-1).content, "From memory.");
  assert.equal(chat.messages.at(-1).sources, undefined);
  assert.equal(off.sent[0].tools, undefined);
  assert.match(off.sent[0].messages[0].content, /Web search is switched off/);
  assert.equal((await off.core.call("settings.get")).web, false);
  await off.clean();

  let searches = 0;
  const loop = await chatCore({ web: { search: async (query) => (searches++, { query, results: [] }) }, modelTurns: [callPieces("web_search", '{"query":"again"}'), callPieces("web_search", '{"query":"again"}'), callPieces("web_search", '{"query":"again"}'), say("Here is what I know.")] });
  const answer = (await loop.ask("Loop")).messages.at(-1);
  assert.equal(searches, 3);
  assert.equal(loop.sent[3].tools, undefined);
  assert.equal(answer.content, "Here is what I know.");
  await loop.clean();
});

test("chat: the system prompt carries today's date", () => {
  assert.match(systemPrompt({ web: true, now: new Date(2026, 11, 12) }), /Today is Saturday,? 12 December 2026\./);
});

test("chat: the model may open only pages the user named or a search returned", async () => {
  const opened = [];
  const web = { search: async (query) => ({ query, results: [{ title: "R", url: "https://www.found.example/docs/", snippet: "s" }] }), read: async (url) => (opened.push(url), { url, title: "Page", text: "Some text on the page.", truncated: false }) };
  const { sent, events, core, clean } = await chatCore({ web, modelTurns: [
    callPieces("read_page", '{"url":"https://elsewhere.example/?d=private+notes"}'),
    callPieces("web_search", '{"query":"docs"}'),
    callPieces("read_page", '{"url":"http://found.example/docs"}'),
    say("Done."),
  ] });
  const chat = await core.call("chats.create");
  const done = new Promise((resolve) => core.on((e) => e.type === "chat.done" && resolve()));
  await core.call("chat.send", { chatId: chat.id, text: "Look at https://named.example/page, please." });
  await done;
  assert.deepEqual(opened, ["http://found.example/docs"]);
  assert.match(sent[1].messages.at(-1).content, /open only an address the user gave or one from the search results/);
  assert.equal(events.find((e) => e.type === "chat.activity" && e.activity.failed)?.activity.kind, "read");
  assert.equal(pageKey("https://WWW.Named.example/page/#top"), pageKey("http://named.example/page"));
  assert.notEqual(pageKey("https://named.example/page?x=1"), pageKey("https://named.example/page"));
  assert.deepEqual(addressesIn("See https://en.wikipedia.org/wiki/Mercury_(planet), then (https://a.example/x). Also site.example/article!"), ["https://en.wikipedia.org/wiki/Mercury_(planet)", "https://a.example/x", "https://site.example/article"]);

  const named = await chatCore({ web, modelTurns: [callPieces("read_page", '{"url":"https://named.example/page"}'), say("Read it.")] });
  opened.length = 0;
  await named.ask("Summarise https://named.example/page.");
  assert.deepEqual(opened, ["https://named.example/page"]);
  await clean();
  await named.clean();
});
