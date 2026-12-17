// Talks to a model that speaks the OpenAI chat format (the local runner, or
// a cloud service) and yields the answer piece by piece as it is written.

export class ModelError extends Error {}

/** Splits a stream of bytes into server-sent-event data lines. */
export async function* sseData(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest.startsWith("data:")) yield rest.slice(5).trim();
}

/**
 * Yields `{ text }` for answer text and `{ thinking }` for the model's own
 * reasoning, then `{ done: true, usage, toolCalls }`. `toolCalls` lists the
 * tools the model asked for ({ id, name, args }), when `tools` were offered.
 */
export async function* streamChat({ baseUrl, apiKey, model = "local", messages, tools, temperature, signal, fetchImpl = fetch }) {
  let response;
  try {
    response = await fetchImpl(`${baseUrl.replace(/\/$/, "")}/v1/chat/completions`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(tools?.length ? { tools: tools.map((tool) => ({ type: "function", function: tool })) } : {}),
        ...(temperature === undefined ? {} : { temperature }),
      }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ModelError("The model could not be reached. It may still be starting.");
  }
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => "");
    let message = detail.slice(0, 200);
    try {
      message = JSON.parse(detail)?.error?.message || message;
    } catch {
      // Not JSON: keep the raw text.
    }
    // The usual cause is a conversation longer than the model can hold.
    throw new ModelError(/context|too (long|large|many)|exceed/i.test(message) ? "This chat has become too long for the model. Start a new chat." : "The model could not answer. Try again, or start a new chat.");
  }

  let usage = null;
  const calls = []; // a tool call arrives in pieces, joined here by its position
  for await (const data of sseData(response.body)) {
    if (!data || data === "[DONE]") continue;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    if (event.error) throw new ModelError(event.error.message || "The model stopped with an error.");
    if (event.usage) usage = event.usage;
    const delta = event.choices?.[0]?.delta;
    if (!delta) continue;
    if (delta.reasoning_content) yield { thinking: delta.reasoning_content };
    if (delta.content) yield { text: delta.content };
    for (const piece of delta.tool_calls || []) {
      const at = piece.index ?? 0;
      const call = (calls[at] ||= { id: "", name: "", raw: "" });
      if (piece.id) call.id = piece.id;
      if (piece.function?.name) call.name += piece.function.name;
      if (piece.function?.arguments) call.raw += piece.function.arguments;
    }
  }
  const toolCalls = calls.filter(Boolean).map((call, index) => {
    const entry = { id: call.id || `call-${index}`, name: call.name, raw: call.raw, args: {} };
    // Small models sometimes send broken JSON: keep the call and mark it.
    try {
      entry.args = JSON.parse(call.raw || "{}");
    } catch (error) {
      entry.argsError = error.message;
    }
    return entry;
  });
  yield { done: true, usage, toolCalls };
}
