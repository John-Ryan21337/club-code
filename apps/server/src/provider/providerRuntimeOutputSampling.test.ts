import { describe, expect, it } from "vitest";
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderItemId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";

import { makeProviderCommandOutputSampler } from "./providerRuntimeOutputSampling.ts";

describe("provider command output sampling", () => {
  it("bounds a 100,000-event flood and preserves interleaved evidence and lifecycle order", () => {
    const sample = makeProviderCommandOutputSampler();
    const output = {
      eventId: EventId.make("output"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex-personal"),
      threadId: ThreadId.make("thread"),
      turnId: TurnId.make("turn"),
      itemId: RuntimeItemId.make("item"),
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "content.delta",
      payload: { streamKind: "command_output", delta: "output" },
      raw: {
        source: "codex.app-server.notification",
        method: "item/commandExecution/outputDelta",
        payload: { threadId: "root", turnId: "turn", itemId: "item" },
      },
    } satisfies ProviderRuntimeEvent;
    const child = {
      ...output,
      raw: {
        ...output.raw,
        payload: { ...output.raw.payload, threadId: "child", turnId: "child-turn" },
      },
      providerRefs: {
        childProviderThreadId: "child",
        providerTurnId: "child-turn",
        providerItemId: ProviderItemId.make("item"),
      },
    };
    const otherChild = {
      ...child,
      raw: { ...child.raw, payload: { ...child.raw.payload, threadId: "other-child" } },
      providerRefs: { ...child.providerRefs, childProviderThreadId: "other-child" },
    };
    const otherOwner = { ...child, providerInstanceId: ProviderInstanceId.make("codex-work") };
    const otherTurn = { ...child, turnId: TurnId.make("other-turn") };
    const otherNativeTurn = {
      ...child,
      raw: { ...child.raw, payload: { ...child.raw.payload, turnId: "next-child-turn" } },
    };
    const completed = {
      ...output,
      type: "turn.completed",
      payload: { state: "completed" },
    } satisfies ProviderRuntimeEvent;
    const assistant = {
      ...output,
      type: "content.delta",
      payload: { streamKind: "assistant_text", delta: "exact assistant text" },
    } satisfies ProviderRuntimeEvent;
    const fileOutput = {
      ...output,
      payload: { streamKind: "file_change_output", delta: "file change output" },
    } satisfies ProviderRuntimeEvent;
    const { raw: _raw, ...unknownSource } = output;
    const sources = [output, child, otherChild, otherOwner, otherTurn, otherNativeTurn];
    const lifecycle: string[] = [];
    const retained: ProviderRuntimeEvent[] = [];
    for (let index = 0; index < 100_000; index += 1) {
      const event = sources[index % sources.length]!;
      if (sample(event, 0)) retained.push(event);
      if (index === 10_000 && sample(assistant, 0)) lifecycle.push(assistant.payload.delta);
      if (index === 50_000 && sample(fileOutput, 0)) lifecycle.push(fileOutput.payload.delta);
      if (index === 90_000 && sample(completed, 0)) lifecycle.push(completed.payload.state);
    }
    expect(retained).toEqual(Array.from({ length: 8 }, () => sources).flat());
    expect(lifecycle).toEqual(["exact assistant text", "file change output", "completed"]);
    expect(sample(output, 249)).toBe(false);
    expect(sample(output, 250)).toBe(true);
    expect(sample(child, 250)).toBe(true);
    expect(sample(unknownSource, 250)).toBe(true);
  });
});
