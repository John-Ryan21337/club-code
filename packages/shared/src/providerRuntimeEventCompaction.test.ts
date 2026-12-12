import {
  EventId,
  ProviderDriverKind,
  ThreadId,
  ProviderRuntimeEvent,
  RuntimeItemId,
  TurnId,
} from "@cafecode/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { PROVIDER_PIPELINE_POLICY, utf8ByteLength } from "./providerPipelinePolicy.ts";
import {
  ASSISTANT_COMPLETION_MAX_BYTES,
  assistantCompletionSourceThreadId,
  compactProviderRuntimeEvent,
  nativeCodexAssistantCompletionProof,
  providerRuntimeEventMaxBytes,
} from "./providerRuntimeEventCompaction.ts";

function commandEvent(output: string): ProviderRuntimeEvent {
  return {
    eventId: EventId.make("event-large-command"),
    provider: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread-large-command"),
    createdAt: "2026-07-16T00:00:00.000Z",
    type: "item.completed",
    payload: {
      itemType: "command_execution",
      status: "completed",
      data: { command: "printf hello", aggregatedOutput: output },
    },
    raw: {
      source: "codex.app-server.notification",
      payload: { item: { result: { stdout: output } } },
    },
  };
}

describe("compactProviderRuntimeEvent", () => {
  it("keeps a 300 KiB assistant delta byte-for-byte rather than appending a preview marker", () => {
    const delta = "x".repeat(300 * 1024);
    const original = assistantDelta(delta);
    const { event } = compactProviderRuntimeEvent(original);
    if (event.type !== "content.delta") throw new Error("Expected the original delta event");
    expect(event.payload.delta.length).toBe(delta.length);
    expect(event.payload.delta === delta).toBe(true);
    expect(event.raw?.payload).toEqual({ threadId: "native-thread" });
    expect(providerRuntimeEventMaxBytes(event)).toBe(ASSISTANT_COMPLETION_MAX_BYTES);
    expect(compactProviderRuntimeEvent(event).event).toEqual(event);
  });

  it("marks a delta that exceeds the encoded byte limit without emitting invented text", () => {
    const delta = "\u{1f642}\r\n".repeat(150_000);
    const original = assistantDelta(delta);
    const { event, stats } = compactProviderRuntimeEvent(original);
    const encoded = JSON.stringify(event);
    const decoded = Schema.decodeUnknownSync(ProviderRuntimeEvent)(JSON.parse(encoded));
    expect(original.payload.delta.length).toBeLessThan(ASSISTANT_COMPLETION_MAX_BYTES);
    expect(decoded).toMatchObject({
      eventId: original.eventId,
      threadId: original.threadId,
      turnId: original.turnId,
      itemId: original.itemId,
      type: "content.delta",
      payload: { streamKind: "assistant_text", delta: "", deltaTextStatus: "oversized" },
      raw: { payload: { threadId: "native-thread" } },
    });
    expect(stats.truncatedStrings).toBe(1);
    expect(encoded).not.toContain("omit");
    expect(compactProviderRuntimeEvent(decoded).event).toEqual(decoded);
  });

  it("does not replay a historical compacted delta as observed assistant text", () => {
    const original = {
      ...assistantDelta("cached preview\u2026"),
      compaction: {
        version: 1,
        originalEncodedBytes: 300_000,
        compactedEncodedBytes: 5_000,
        sha256: "digest",
        truncatedStrings: 1,
        omittedArrayItems: 0,
        omittedObjectKeys: 0,
        depthOmissions: 0,
      },
    } as const;
    const { event } = compactProviderRuntimeEvent(original);
    expect(event).toMatchObject({
      payload: { delta: "", deltaTextStatus: "legacy-compacted" },
    });
    expect(JSON.stringify(event)).not.toContain("cached preview");
  });

  it("keeps small events byte-for-byte unchanged", () => {
    const event = commandEvent("ok");
    const result = compactProviderRuntimeEvent(event);
    expect(result.event).toBe(event);
    expect(result.stats.compacted).toBe(false);
  });

  it("bounds multi-megabyte nested command output and preserves identity", () => {
    const event = commandEvent("🙂".repeat(1_100_000));
    const result = compactProviderRuntimeEvent(event);
    const encoded = JSON.stringify(result.event);

    expect(result.stats.compacted).toBe(true);
    expect(utf8ByteLength(encoded)).toBeLessThanOrEqual(
      PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
    );
    expect(result.event.eventId).toBe(event.eventId);
    expect(result.event.threadId).toBe(event.threadId);
    expect(result.event.type).toBe("item.completed");
    expect(result.event.compaction?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(encoded).not.toContain("🙂".repeat(10_000));
  });

  it("also compacts native payloads during the aggressive pass", () => {
    const input = commandEvent("small canonical output");
    const native = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`field-${index}`, "x".repeat(9_000)]),
    );
    const { event, stats } = compactProviderRuntimeEvent({
      ...input,
      raw: { source: "codex.app-server.notification", payload: native },
    });
    expect(utf8ByteLength(JSON.stringify(event))).toBeLessThanOrEqual(
      PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
    );
    expect(providerRuntimeEventMaxBytes(event)).toBe(
      PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
    );
    expect(stats.truncatedStrings).toBeGreaterThan(0);
  });

  it("does not split a surrogate pair at preview boundaries", () => {
    const event = commandEvent(`${"x".repeat(300_000)}\ud83d\ude42`);
    const result = compactProviderRuntimeEvent(event);
    expect(JSON.stringify(result.event)).not.toContain("�");
  });
});

function assistantDelta(delta: string) {
  return {
    eventId: EventId.make("event-assistant-delta"),
    provider: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread-assistant"),
    turnId: TurnId.make("assistant-turn"),
    itemId: RuntimeItemId.make("assistant-item"),
    createdAt: "2026-07-16T00:00:00.000Z",
    type: "content.delta",
    payload: { streamKind: "assistant_text", delta, contentIndex: 0 },
    raw: {
      source: "codex.app-server.notification",
      method: "item/agentMessage/delta",
      payload: { threadId: "native-thread", delta, unrelatedPrivateField: "omit" },
    },
  } as const satisfies ProviderRuntimeEvent;
}

function assistantEvent(detail: string): Extract<ProviderRuntimeEvent, { type: "item.completed" }> {
  const itemId = RuntimeItemId.make("assistant-item");
  const turnId = TurnId.make("assistant-turn");
  const native = {
    threadId: "native-thread",
    turnId,
    item: { type: "agentMessage", id: itemId, text: detail, phase: "final_answer" },
  };
  return {
    eventId: EventId.make("event-assistant-completion"),
    provider: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread-assistant"),
    turnId,
    itemId,
    createdAt: "2026-07-16T00:00:00.000Z",
    type: "item.completed",
    payload: {
      itemType: "assistant_message",
      status: "completed",
      detail,
      questions: [{ title: "Anything else?" }],
      data: native,
    },
    raw: {
      source: "codex.app-server.notification",
      method: "item/completed",
      payload: { ...native, unrelatedPrivateField: "private provider payload" },
    },
  };
}

describe("assistant completion transport", () => {
  it("keeps a large exact answer once, removes native bodies, and verifies it after decoding", () => {
    const text = `  ${'markup \\" \u{1f642}\r\n'.repeat(47_000)}\n`;
    const input = assistantEvent(text);
    const { event, stats } = compactProviderRuntimeEvent(input);
    const encoded = JSON.stringify(event);
    expect(stats.originalEncodedBytes).toBeGreaterThan(ASSISTANT_COMPLETION_MAX_BYTES);
    expect(stats.compactedEncodedBytes).toBe(utf8ByteLength(encoded));
    expect(stats.compactedEncodedBytes).toBeGreaterThan(
      PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
    );
    expect(stats.compactedEncodedBytes).toBeLessThanOrEqual(ASSISTANT_COMPLETION_MAX_BYTES);
    expect(stats.truncatedStrings).toBe(0);
    expect(providerRuntimeEventMaxBytes(event)).toBe(ASSISTANT_COMPLETION_MAX_BYTES);
    expect(encoded).not.toContain("private provider payload");
    expect(event.raw).toBeUndefined();

    const decoded = Schema.decodeUnknownSync(ProviderRuntimeEvent)(JSON.parse(encoded));
    expect(decoded.type).toBe("item.completed");
    if (decoded.type !== "item.completed") return;
    expect(decoded.payload.detail).toBe(text);
    expect(decoded.payload.data).toBeUndefined();
    expect(decoded.payload.questions).toEqual(input.payload.questions);
    expect(assistantCompletionSourceThreadId(decoded)).toBe("native-thread");
    expect(nativeCodexAssistantCompletionProof(decoded)).toMatchObject({
      threadId: "native-thread",
      turnId: input.turnId,
      itemId: input.itemId,
      phase: "final_answer",
    });
    expect(compactProviderRuntimeEvent(decoded).event).toEqual(decoded);
    expect(
      nativeCodexAssistantCompletionProof({
        ...decoded,
        payload: { ...decoded.payload, detail: `${text}!` },
      }),
    ).toBeUndefined();
  });

  it("preserves child native identity when the turn routes through its parent", () => {
    const input = {
      ...assistantEvent("Child text"),
      turnId: TurnId.make("parent-turn"),
      providerRefs: { childProviderThreadId: "native-thread" },
    };
    const { event } = compactProviderRuntimeEvent(input);
    expect(nativeCodexAssistantCompletionProof(event)).toMatchObject({
      threadId: "native-thread",
      turnId: "assistant-turn",
      itemId: input.itemId,
    });
    const wrongChild = { ...event, providerRefs: { childProviderThreadId: "unrelated-thread" } };
    expect(nativeCodexAssistantCompletionProof(wrongChild)).toBeUndefined();
  });

  it("keeps the terminal and optional questions even when its escaped body exceeds the limit", () => {
    const input = assistantEvent("\r\n".repeat(ASSISTANT_COMPLETION_MAX_BYTES / 3));
    const { event } = compactProviderRuntimeEvent(input);
    expect(event).toMatchObject({
      eventId: input.eventId,
      itemId: input.itemId,
      turnId: input.turnId,
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        status: "completed",
        assistantCompletion: { textStatus: "oversized" },
        questions: input.payload.questions,
      },
    });
    expect(event.raw).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain("\\r\\n");
    expect(assistantCompletionSourceThreadId(event)).toBe("native-thread");
    expect(nativeCodexAssistantCompletionProof(event)).toBeUndefined();
    expect(compactProviderRuntimeEvent(event).event).toEqual(event);
  });

  it("does not turn a historical compacted preview into exact text", () => {
    const input = {
      ...assistantEvent("Earlier preview\u2026"),
      compaction: {
        version: 1,
        originalEncodedBytes: 300_000,
        compactedEncodedBytes: 5_000,
        sha256: "digest",
        truncatedStrings: 1,
        omittedArrayItems: 0,
        omittedObjectKeys: 0,
        depthOmissions: 0,
      },
    } as const;
    const { event } = compactProviderRuntimeEvent(input);
    expect(event).toMatchObject({
      payload: { assistantCompletion: { textStatus: "legacy-compacted" } },
    });
    expect(JSON.stringify(event)).not.toContain("Earlier preview");
    expect(assistantCompletionSourceThreadId(event)).toBe("native-thread");
    expect(nativeCodexAssistantCompletionProof(event)).toBeUndefined();
  });

  it("keeps a terminal with an empty body and allowlists optional question fields", () => {
    const input = assistantEvent("");
    const questions = [{ title: "Keep this question?", options: ["Yes"], privateData: "omit" }];
    const { event } = compactProviderRuntimeEvent({
      ...input,
      payload: { ...input.payload, questions },
    });
    const decoded = Schema.decodeUnknownSync(ProviderRuntimeEvent)(
      JSON.parse(JSON.stringify(event)),
    );
    expect(decoded).toEqual(event);
    expect(event.payload).toEqual({
      itemType: "assistant_message",
      status: "completed",
      assistantSourceThreadId: "native-thread",
      questions: [{ title: "Keep this question?", options: ["Yes"] }],
    });
  });
});
