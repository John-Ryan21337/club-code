const ENDPOINT = "https://api.x.ai/v1/responses";
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_STREAM_BYTES = 2 * 1024 * 1024;
const MAX_FRAME_CHARS = 512 * 1024;
const MAX_EVENTS = 8192;

function invalid(): never {
  throw new Error("Invalid Grok API response.");
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function outputText(value: unknown, added = false): string {
  if (!Array.isArray(value) || value.length > 32) return invalid();
  let text = "";
  for (const entry of value) {
    const item = object(entry);
    if (item.type === "reasoning") continue;
    if (added && item.type === "message" && item.role === "assistant" && item.content === undefined)
      continue;
    if (
      item.type !== "message" ||
      item.role !== "assistant" ||
      !Array.isArray(item.content) ||
      item.content.length > 32
    ) {
      return invalid();
    }
    for (const entry of item.content) {
      const part = object(entry);
      if (part.type !== "output_text" || typeof part.text !== "string") return invalid();
      text += part.text;
      if (text.length > MAX_OUTPUT_CHARS) return invalid();
    }
  }
  return text;
}

const METADATA_EVENTS = new Set([
  "response.reasoning_summary_part.added",
  "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.delta",
  "response.reasoning_summary_text.done",
]);

// xAI's Responses stream ends at response.completed, without a [DONE] sentinel.
// https://docs.grok.com/developers/model-capabilities/text/streaming
async function readText(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onDelta: (delta: string) => void,
): Promise<string> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let events = 0;
  let sequence = -1;
  let pending = "";
  let eventName: string | undefined;
  let data = "";
  let responseId: string | undefined;
  let streamedChars = 0;
  const streamed: string[] = [];
  let doneText = "";
  let doneItems = "";

  const dispatch = (type: string | undefined, data: string): string | undefined => {
    if (++events > MAX_EVENTS || !type) return invalid();
    const event = object(JSON.parse(data));
    if (
      event.type !== type ||
      typeof event.sequence_number !== "number" ||
      !Number.isSafeInteger(event.sequence_number) ||
      event.sequence_number <= sequence
    ) {
      return invalid();
    }
    sequence = event.sequence_number;

    if (type === "response.created") {
      const response = object(event.response);
      if (
        responseId !== undefined ||
        typeof response.id !== "string" ||
        response.id.length === 0 ||
        response.id.length > 256 ||
        response.status !== "in_progress" ||
        response.store !== false ||
        outputText(response.output) !== ""
      ) {
        return invalid();
      }
      responseId = response.id;
      return;
    }
    if (responseId === undefined) return invalid();
    if (type === "response.in_progress" || type === "response.completed") {
      const response = object(event.response);
      if (
        response.id !== responseId ||
        response.error != null ||
        (response.store !== undefined && response.store !== false) ||
        (response.tools !== undefined &&
          (!Array.isArray(response.tools) || response.tools.length > 0))
      ) {
        return invalid();
      }
      if (type === "response.in_progress") {
        if (response.status !== "in_progress" || outputText(response.output) !== "")
          return invalid();
        return;
      }
      if (response.status !== "completed" || response.incomplete_details != null) return invalid();
      const text =
        response.output === undefined ? doneText || doneItems : outputText(response.output);
      if (
        text.trim().length === 0 ||
        (streamed.length > 0 && streamed.join("") !== text) ||
        (doneText && doneText !== text) ||
        (doneItems && doneItems !== text)
      )
        return invalid();
      return text;
    }
    if (type === "response.output_item.added") {
      outputText([event.item], true);
    } else if (type === "response.output_item.done") {
      doneItems += outputText([event.item]);
      if (doneItems.length > MAX_OUTPUT_CHARS) return invalid();
    } else if (type === "response.content_part.added" || type === "response.content_part.done") {
      if (object(event.part).type !== "output_text") return invalid();
    } else if (type === "response.output_text.done") {
      if (typeof event.text !== "string") return invalid();
      doneText += event.text;
      if (doneText.length > MAX_OUTPUT_CHARS) return invalid();
    } else if (type === "response.output_text.delta") {
      if (typeof event.delta !== "string") return invalid();
      streamedChars += event.delta.length;
      if (streamedChars > MAX_OUTPUT_CHARS) return invalid();
      if (event.delta) {
        streamed.push(event.delta);
        onDelta(event.delta);
      }
    } else if (!METADATA_EVENTS.has(type)) {
      // Includes function/tool output, refusal, incomplete, and failed events.
      return invalid();
    }
    return;
  };

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return invalid();
      bytes += value.byteLength;
      if (bytes > MAX_STREAM_BYTES) return invalid();
      pending += decoder.decode(value, { stream: true });
      let start = 0;
      for (;;) {
        const end = pending.indexOf("\n", start);
        if (end === -1) break;
        if (end - start > MAX_FRAME_CHARS) return invalid();
        const line = pending.slice(start, end).replace(/\r$/u, "");
        start = end + 1;
        if (line === "") {
          if (data) {
            const final = dispatch(eventName, data);
            if (final !== undefined) return final;
          } else if (eventName !== undefined) return invalid();
          eventName = undefined;
          data = "";
        } else if (line.startsWith("event:")) {
          if (eventName !== undefined) return invalid();
          eventName = line.slice(6).trimStart();
        } else if (line.startsWith("data:")) {
          const fragment = line.slice(5).replace(/^ /u, "");
          data = data ? `${data}\n${fragment}` : fragment;
          if (data.length > MAX_FRAME_CHARS) return invalid();
        }
      }
      pending = pending.slice(start);
      if (pending.length > MAX_FRAME_CHARS) return invalid();
    }
    return invalid();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export interface GrokMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export function grokRequestBody(model: string, messages: ReadonlyArray<GrokMessage>): string {
  return JSON.stringify({
    model,
    input: messages,
    stream: true,
    store: false,
    tools: [],
    tool_choice: "none",
    max_output_tokens: 4096,
  });
}

export async function requestGrokText(input: {
  readonly fetch: typeof globalThis.fetch;
  readonly key: string;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly onDelta: (delta: string) => void;
}): Promise<string> {
  input.signal.throwIfAborted();
  const response = await input.fetch(ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.key}`,
      "content-type": "application/json",
      accept: "text/event-stream",
    },
    body: input.body,
    signal: input.signal,
    redirect: "error",
  });
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (
    input.signal.aborted ||
    response.status !== 200 ||
    response.redirected ||
    mediaType !== "text/event-stream" ||
    !response.body
  ) {
    void response.body?.cancel().catch(() => {});
    return invalid();
  }
  let tail = "";
  const text = await readText(response.body, input.signal, (delta) => {
    const merged = tail + delta;
    if (merged.includes(input.key)) return invalid();
    // Hold a suffix only while it can still become the bearer key.
    let end = merged.length;
    for (let start = Math.max(0, end - input.key.length + 1); start < end; start++) {
      if (merged[start] === input.key[0] && input.key.startsWith(merged.slice(start))) {
        end = start;
        break;
      }
    }
    tail = merged.slice(end);
    if (end > 0) input.onDelta(merged.slice(0, end));
  });
  if (text.includes(input.key)) return invalid();
  if (tail) input.onDelta(tail);
  return text;
}
