import { join } from "node:path";

import {
  ModelSelection,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vitest";

import { makeGrokAdapter } from "./GrokAdapter.ts";

const model = "grok-fixture";
const instanceId = ProviderInstanceId.make("paid-grok-fixture");
const threadId = ThreadId.make("grok-text-thread");
const secondThread = ThreadId.make("grok-text-other-thread");
const key = "xai-synthetic-not-a-credential";
const cwd = join(process.cwd(), "grok-project-fixture");
const changedCwd = join(process.cwd(), "grok-other-project-fixture");
const start = {
  threadId,
  providerInstanceId: instanceId,
  runtimeMode: "approval-required",
} as const;
const modelSelection = Schema.decodeUnknownSync(ModelSelection)({ provider: instanceId, model });

function frame(sequence_number: number, type: string, fields: Record<string, unknown>): string {
  return `event: ${type}\r\ndata: ${JSON.stringify({ sequence_number, type, ...fields })}\r\n\r\n`;
}

const created = frame(0, "response.created", {
  response: {
    id: "response-fixture",
    object: "response",
    status: "in_progress",
    store: false,
    output: [],
  },
});

function complete(text: string, response = {}) {
  return frame(7, "response.completed", {
    response: {
      id: "response-fixture",
      status: "completed",
      store: false,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      ...response,
    },
  });
}

function stream(text: string) {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 11) controller.enqueue(bytes.subarray(i, i + 11));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

function fixture(
  fetch: typeof globalThis.fetch,
  options: { enabled?: boolean; resolveKey?: () => Promise<string | undefined> } = {},
) {
  return Effect.gen(function* () {
    const adapter = yield* makeGrokAdapter({
      instanceId,
      model,
      fetch,
      enabled: options.enabled ?? true,
      resolveKey: options.resolveKey ?? (async () => key),
    });
    const events: ProviderRuntimeEvent[] = [];
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ),
      Effect.forkScoped,
    );
    return { adapter, events };
  });
}

const awaitTerminal = (events: ProviderRuntimeEvent[], id: TurnId) =>
  Effect.promise(async () => {
    await expect
      .poll(() => events.find((event) => event.type === "turn.completed" && event.turnId === id))
      .toBeDefined();
    return events.find((event) => event.type === "turn.completed" && event.turnId === id);
  });

describe("Grok API text adapter", () => {
  it("uses paid consent and posts only this chat's completed text history", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockImplementation(async () =>
              stream(
                created +
                  frame(2, "response.output_text.delta", { delta: "Hello " }) +
                  frame(3, "response.output_text.delta", { delta: "世界" }) +
                  complete("Hello 世界"),
              ),
            );
          fetch.mockImplementationOnce(async () =>
            stream(
              created +
                frame(1, "response.output_item.added", {
                  item: { type: "message", role: "assistant" },
                }) +
                frame(2, "response.output_text.delta", { delta: "Hello " }) +
                frame(3, "response.output_text.delta", { delta: "世界" }) +
                frame(4, "response.output_text.done", { text: "Hello 世界" }) +
                complete("Hello 世界", { output: undefined }),
            ),
          );
          const resolveKey = vi.fn(async () => key);
          const { adapter, events } = yield* fixture(fetch, { resolveKey });
          const session = yield* adapter.startSession({ ...start, cwd, modelSelection });
          const sessionMetadata = { threadId, cwd, model, providerInstanceId: instanceId };
          expect(session).toMatchObject(sessionMetadata);
          expect(session.resumeCursor).toBeUndefined();
          expect(fetch).not.toHaveBeenCalled();
          const first = yield* adapter.sendTurn({ threadId, modelSelection, input: "first" });
          expect((yield* awaitTerminal(events, first.turnId))?.payload).toMatchObject({
            state: "completed",
          });
          expect(
            events.filter((ev) => ev.type === "content.delta").map((ev) => ev.payload.delta),
          ).toEqual(["Hello ", "世界"]);
          expect(yield* adapter.listSessions()).toMatchObject([sessionMetadata]);
          const second = yield* adapter.sendTurn({ threadId, modelSelection, input: "second" });
          expect((yield* awaitTerminal(events, second.turnId))?.payload).toMatchObject({
            state: "completed",
          });
          expect(yield* adapter.listSessions()).toMatchObject([sessionMetadata]);
          expect(
            events.filter(
              (event) => event.type === "session.started" && event.threadId === threadId,
            ),
          ).toHaveLength(1);
          yield* adapter.startSession({ ...start, threadId: secondThread });
          const isolated = yield* adapter.sendTurn({ threadId: secondThread, input: "other" });
          yield* awaitTerminal(events, isolated.turnId);

          expect(resolveKey).toHaveBeenCalledTimes(5);
          expect(fetch.mock.calls.map(([url]) => url)).toEqual(
            Array(3).fill("https://api.x.ai/v1/responses"),
          );
          const options = fetch.mock.calls[1]?.[1];
          expect(options).toMatchObject({
            method: "POST",
            redirect: "error",
            headers: { authorization: `Bearer ${key}` },
          });
          expect(JSON.parse(String(options?.body))).toEqual({
            model,
            stream: true,
            store: false,
            tools: [],
            tool_choice: "none",
            max_output_tokens: 4096,
            input: [
              { role: "user", content: "first" },
              { role: "assistant", content: "Hello 世界" },
              { role: "user", content: "second" },
            ],
          });
          expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body)).input).toEqual([
            { role: "user", content: "other" },
          ]);
          expect(String(fetch.mock.calls[0]?.[1]?.body)).not.toContain(JSON.stringify(cwd));
          expect(JSON.stringify(events)).not.toContain(key);
        }),
      ),
    ));

  it("starts a fresh text history when the reactor changes an idle session's cwd", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockImplementation(async () => stream(created + complete("reply")));
          const { adapter, events } = yield* fixture(fetch);
          yield* adapter.startSession({ ...start, cwd });
          const before = yield* adapter.sendTurn({ threadId, input: "old project message" });
          expect((yield* awaitTerminal(events, before.turnId))?.payload).toMatchObject({
            state: "completed",
          });

          expect(yield* Effect.flip(adapter.startSession({ ...start, cwd }))).toMatchObject({
            issue: expect.stringContaining("already has a Grok API session"),
          });
          expect(yield* adapter.startSession({ ...start, cwd: changedCwd })).toMatchObject({
            cwd: changedCwd,
            providerInstanceId: instanceId,
          });
          const after = yield* adapter.sendTurn({ threadId, input: "new project message" });
          expect((yield* awaitTerminal(events, after.turnId))?.payload).toMatchObject({
            state: "completed",
          });
          expect(yield* adapter.listSessions()).toMatchObject([{ threadId, cwd: changedCwd }]);
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).input).toEqual([
            { role: "user", content: "new project message" },
          ]);
          expect(String(fetch.mock.calls[1]?.[1]?.body)).not.toContain(JSON.stringify(changedCwd));
        }),
      ),
    ));

  it("requires active consent, exact key continuity and Supervised chat", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fetch = vi.fn<typeof globalThis.fetch>();
          let activeKey: string | undefined = key;
          const resolveKey = vi.fn(async () => activeKey);
          const disabled = yield* fixture(fetch, { resolveKey, enabled: false });
          expect(yield* Effect.flip(disabled.adapter.startSession(start))).toMatchObject({
            _tag: "ProviderAdapterValidationError",
          });
          const { adapter } = yield* fixture(fetch, { resolveKey });
          for (const override of [
            { runtimeMode: "full-access" },
            { resumeCursor: { sessionId: "cli-thread" } },
            { modelSelection: { instanceId, model: "other-model" } },
          ] as const) {
            expect(
              yield* Effect.flip(adapter.startSession({ ...start, ...override })),
            ).toMatchObject({ _tag: "ProviderAdapterValidationError" });
          }
          expect(resolveKey).not.toHaveBeenCalled();
          yield* adapter.startSession(start);
          expect(
            yield* Effect.flip(adapter.sendTurn({ threadId, input: `my key is ${key}` })),
          ).toMatchObject({ issue: expect.stringContaining("Remove the xAI API key") });
          activeKey = "another-synthetic-key";
          expect(
            yield* Effect.flip(adapter.sendTurn({ threadId, input: "blocked" })),
          ).toMatchObject({ issue: expect.stringContaining("key changed") });
          expect(yield* adapter.hasSession(threadId)).toBe(false);
          yield* adapter.startSession(start);
          activeKey = undefined;
          expect(
            yield* Effect.flip(adapter.sendTurn({ threadId, input: "also blocked" })),
          ).toMatchObject({ issue: expect.stringContaining("Enable paid usage") });
          expect(fetch).not.toHaveBeenCalled();
        }),
      ),
    ));

  it.each([
    [
      "duplicate sequence",
      created +
        frame(2, "response.output_text.delta", { delta: "twice" }) +
        frame(2, "response.output_text.delta", { delta: "twice" }) +
        complete("twicetwice"),
    ],
    [
      "tool item",
      created +
        frame(2, "response.output_item.added", {
          item: { type: "function_call", arguments: key },
        }) +
        complete("ignored"),
    ],
    ["incomplete stream", created + frame(2, "response.output_text.delta", { delta: "partial" })],
    [
      "abbreviated completion without done text",
      created +
        frame(2, "response.output_text.delta", { delta: "partial" }) +
        complete("partial", { output: undefined }),
    ],
    [
      "mismatched completion",
      created +
        frame(2, "response.output_text.delta", { delta: "partial" }) +
        complete("different"),
    ],
    ["provider attempted storage", created + complete("different", { store: true })],
    [
      "credential echo split across deltas",
      created +
        frame(2, "response.output_text.delta", { delta: "xai-synthetic-" }) +
        frame(3, "response.output_text.delta", { delta: "not-a-credential" }) +
        complete(key),
    ],
  ])("fails closed with %s and never retries", (_scenario, wire) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockImplementation(async () => stream(wire));
          const { adapter, events } = yield* fixture(fetch);
          yield* adapter.startSession(start);
          const turn = yield* adapter.sendTurn({ threadId, input: "paid test" });
          expect((yield* awaitTerminal(events, turn.turnId))?.payload).toMatchObject({
            state: "failed",
            errorMessage: expect.stringContaining("did not confirm"),
          });
          expect(yield* adapter.hasSession(threadId)).toBe(false);
          expect(fetch).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(events)).not.toContain(key);
          expect(events.filter((ev) => ev.type === "turn.completed")).toHaveLength(1);
          expect(events.some((ev) => ev.type === "item.completed")).toBe(false);
        }),
      ),
    ),
  );

  it("aborts only the requested turn and scraps the uncertain history", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cancel = vi.fn();
          const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
            async () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode(created));
                  },
                  cancel,
                }),
                { headers: { "content-type": "text/event-stream" } },
              ),
          );
          const { adapter, events } = yield* fixture(fetch);
          yield* adapter.startSession(start);
          const active = yield* adapter.sendTurn({ threadId, input: "cancel test" });
          expect(
            yield* Effect.flip(adapter.startSession({ ...start, cwd: changedCwd })),
          ).toMatchObject({ issue: expect.stringContaining("already has a Grok API session") });
          yield* adapter.interruptTurn(threadId, TurnId.make("stale-turn"));
          yield* adapter.interruptTurn(threadId);
          expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
          expect(
            yield* Effect.flip(adapter.sendTurn({ threadId, input: "duplicate" })),
          ).toMatchObject({ issue: expect.stringContaining("active Grok API turn") });
          yield* adapter.interruptTurn(threadId, active.turnId);
          expect((yield* awaitTerminal(events, active.turnId))?.payload).toMatchObject({
            state: "interrupted",
          });
          expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(yield* adapter.hasSession(threadId)).toBe(false);
          expect(events.filter((ev) => ev.type === "turn.completed")).toHaveLength(1);
        }),
      ),
    ));
});
