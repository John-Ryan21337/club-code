// @effect-diagnostics nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  Options as ClaudeQueryOptions,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  SDKControlInterruptResponse,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalRequestId,
  ClaudeSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderItemId,
  ProviderRuntimeEvent,
  type RuntimeMode,
  RuntimeTaskId,
  ThreadId,
  TurnId,
  ProviderInstanceId,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { attachmentRelativePath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "../Errors.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import {
  PROVIDER_ADAPTER_EVENT_QUEUE_CAPACITY,
  ProviderJournalBackpressure,
} from "../providerRuntimeOutputSampling.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import type { ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import {
  CLAUDE_ULTRA_CACHING_APPEND_PROMPT,
  claudeProjectDirectoryName,
  encodeClaudeProjectDirectoryName,
  makeClaudeAdapter,
  resolveClaudeModelSessionOptions,
  type ClaudeAdapterLiveOptions,
} from "./ClaudeAdapter.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

// Test-local service tag so the rest of the file can keep using `yield* ClaudeAdapter`.
class ClaudeAdapter extends Context.Service<ClaudeAdapter, ClaudeAdapterShape>()(
  "test/ClaudeAdapter",
) {}

class FakeClaudeQuery implements AsyncIterable<SDKMessage> {
  private readonly queue: Array<SDKMessage> = [];
  private readonly waiters: Array<{
    readonly resolve: (value: IteratorResult<SDKMessage>) => void;
    readonly reject: (reason: unknown) => void;
  }> = [];
  private done = false;
  private failure: unknown | undefined;

  public readonly interruptCalls: Array<void> = [];
  public readonly cancelAsyncMessageCalls: Array<string> = [];
  public readonly setModelCalls: Array<string | undefined> = [];
  public readonly setPermissionModeCalls: Array<string> = [];
  public permissionModeReceipt: (
    mode: PermissionMode,
  ) => { mode?: PermissionMode } | undefined | Promise<undefined> = (mode) => ({ mode });
  public readonly setMaxThinkingTokensCalls: Array<number | null> = [];
  public interruptResponse:
    | SDKControlInterruptResponse
    | undefined
    | Promise<SDKControlInterruptResponse | undefined>;
  public cancelAsyncMessageResult = true;
  public closeCalls = 0;
  public receivedMessages = 0;

  emit(message: SDKMessage): void {
    if (this.done) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      this.receivedMessages += 1;
      waiter.resolve({ done: false, value: message });
      return;
    }
    this.queue.push(message);
  }

  fail(cause: unknown): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.failure = cause;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(cause);
    }
  }

  finish(): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.failure = undefined;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  readonly interrupt = async (): Promise<SDKControlInterruptResponse | undefined> => {
    this.interruptCalls.push(undefined);
    return this.interruptResponse;
  };

  async cancelAsyncMessage(messageUuid: string): Promise<boolean> {
    this.cancelAsyncMessageCalls.push(messageUuid);
    return this.cancelAsyncMessageResult;
  }

  readonly setModel = async (model?: string): Promise<void> => {
    this.setModelCalls.push(model);
  };

  readonly setPermissionMode = async (
    mode: PermissionMode,
  ): Promise<{ mode?: PermissionMode } | undefined> => {
    this.setPermissionModeCalls.push(mode);
    return this.permissionModeReceipt(mode);
  };

  readonly setMaxThinkingTokens = async (
    maxThinkingTokens: number | null,
    _thinkingDisplay?: "summarized" | "omitted" | null,
  ): Promise<void> => {
    this.setMaxThinkingTokensCalls.push(maxThinkingTokens);
  };

  readonly close = (): void => {
    this.closeCalls += 1;
    this.finish();
  };

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        if (this.queue.length > 0) {
          const value = this.queue.shift();
          if (value) {
            this.receivedMessages += 1;
            return Promise.resolve({
              done: false,
              value,
            });
          }
        }
        if (this.failure !== undefined) {
          const failure = this.failure;
          this.failure = undefined;
          return Promise.reject(failure);
        }
        if (this.done) {
          return Promise.resolve({
            done: true,
            value: undefined,
          });
        }
        return new Promise((resolve, reject) => {
          this.waiters.push({
            resolve,
            reject,
          });
        });
      },
    };
  }
}

class PendingReadClaudeQuery extends FakeClaudeQuery {
  private releaseRead!: () => void;
  private started!: () => void;
  private readonly readGate = new Promise<void>((resolve) => {
    this.releaseRead = resolve;
  });
  readonly readStarted = new Promise<void>((resolve) => {
    this.started = resolve;
  });
  readerFinished = false;
  failClose = false;
  readonly closing = Promise.withResolvers<void>();
  readonly retirementGate: Promise<void>;
  releaseRetirement!: () => void;

  constructor(blockRetirement = false) {
    super();
    this.retirementGate = new Promise<void>((resolve) => {
      this.releaseRetirement = resolve;
    });
    if (!blockRetirement) this.releaseRetirement();
  }

  override readonly close = () => {
    this.closeCalls++;
    this.closing.resolve();
    if (this.failClose) throw new Error("fixture close failure");
    this.releaseRead();
  };

  override async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
    this.started();
    try {
      await this.readGate;
    } finally {
      await this.retirementGate;
      this.readerFinished = true;
    }
  }
}

// The resume-transcript assertions below must not see an ambient
// CLAUDE_CONFIG_DIR (e.g. when this suite runs inside a Claude Code session),
// since makeClaudeEnvironment deliberately preserves an explicit one over the
// configured Claude homePath. Drop it so transcript lookup resolves under each
// test's temporary home deterministically.
const baseEnvWithoutClaudeConfigDir = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR;
  return env;
};

function makeHarness(config?: {
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: ClaudeAdapterLiveOptions["nativeEventLogger"];
  readonly cwd?: string;
  readonly baseDir?: string;
  readonly claudeConfig?: Partial<ClaudeSettings>;
  readonly instanceId?: ProviderInstanceId;
  readonly onAuthStatusChanged?: ClaudeAdapterLiveOptions["onAuthStatusChanged"];
  readonly replacementQuery?: FakeClaudeQuery;
  readonly boundedHandoff?: boolean;
}) {
  const query = new FakeClaudeQuery();
  let createInput:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
        readonly options: ClaudeQueryOptions;
      }
    | undefined;

  const adapterOptions: ClaudeAdapterLiveOptions = {
    ...(config?.instanceId ? { instanceId: config.instanceId } : {}),
    environment: baseEnvWithoutClaudeConfigDir(),
    createQuery: (input) => {
      const createdQuery = createInput === undefined ? query : (config?.replacementQuery ?? query);
      createInput = input;
      return createdQuery;
    },
    ...(config?.nativeEventLogger
      ? {
          nativeEventLogger: config.nativeEventLogger,
        }
      : {}),
    ...(config?.nativeEventLogPath
      ? {
          nativeEventLogPath: config.nativeEventLogPath,
        }
      : {}),
    ...(config?.onAuthStatusChanged
      ? {
          onAuthStatusChanged: config.onAuthStatusChanged,
        }
      : {}),
  };

  return {
    layer: Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings(config?.claudeConfig ?? {});
        return yield* makeClaudeAdapter(claudeConfig, adapterOptions);
      }),
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(
          config?.cwd ?? "/tmp/claude-adapter-test",
          config?.baseDir ?? "/tmp",
        ),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(Layer.succeed(ProviderJournalBackpressure, config?.boundedHandoff ?? false)),
    ),
    query,
    getLastCreateQueryInput: () => createInput,
  };
}

function makeDeterministicRandomService(seed = 0x1234_5678): {
  nextIntUnsafe: () => number;
  nextDoubleUnsafe: () => number;
} {
  let state = seed >>> 0;
  const nextIntUnsafe = (): number => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return state;
  };

  return {
    nextIntUnsafe,
    nextDoubleUnsafe: () => nextIntUnsafe() / 0x1_0000_0000,
  };
}

async function readFirstPromptText(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<string | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  if (typeof next.value.message.content === "string") {
    return next.value.message.content;
  }
  const content = next.value.message.content[0];
  if (!content || content.type !== "text") {
    return undefined;
  }
  return content.text;
}

async function readFirstPromptMessage(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<SDKUserMessage | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  return next.value;
}

async function readPromptMessages(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
  count: number,
): Promise<SDKUserMessage[]> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return [];
  }
  const messages: SDKUserMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    const next = await iterator.next();
    if (next.done) {
      break;
    }
    messages.push(next.value);
  }
  return messages;
}

function promptMessageText(message: SDKUserMessage | undefined): string | undefined {
  if (!message) {
    return undefined;
  }
  if (typeof message.message.content === "string") {
    return message.message.content;
  }
  const content = message.message.content[0];
  if (!content || content.type !== "text") {
    return undefined;
  }
  return content.text;
}

const CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE =
  "This conversation no longer fits in Claude's selected context window and automatic compaction failed. Select the 1M context window or start a new thread.";
const CLAUDE_CONTEXT_RECOVERY_STARTED_WARNING =
  "Claude refused the prompt because the conversation exceeded the selected context window; compacting and retrying once.";
const PROMPT_TOO_LONG_SESSION_ID = "claude-session-prompt-too-long";
const ZERO_CLAUDE_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
} as const;

function promptIteratorFor(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): AsyncIterator<SDKUserMessage> {
  if (!input) {
    throw new Error("Expected Claude query input.");
  }
  return input.prompt[Symbol.asyncIterator]();
}

async function nextPromptMessage(iterator: AsyncIterator<SDKUserMessage>): Promise<SDKUserMessage> {
  const next = await iterator.next();
  if (next.done) {
    throw new Error("Expected another queued Claude prompt message.");
  }
  return next.value;
}

/**
 * Resolve the next queued prompt, or `undefined` when none is queued within the
 * window. Use only as a test's final prompt read: a timed-out read leaves its
 * pending `next()` attached to the iterator.
 */
async function nextPromptMessageWithin(
  iterator: AsyncIterator<SDKUserMessage>,
  timeoutMs: number,
): Promise<SDKUserMessage | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([
      iterator.next().then((next) => (next.done ? undefined : next.value)),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Emit Claude Code's local context-window refusal: a synthetic, zero-usage
 * assistant record followed by the `prompt_too_long` result correlated to the
 * refused prompt UUID.
 */
function emitPromptTooLongRefusal(query: FakeClaudeQuery, promptUuid: string, label: string): void {
  query.emit({
    type: "assistant",
    session_id: PROMPT_TOO_LONG_SESSION_ID,
    uuid: `assistant-refusal-${label}`,
    parent_tool_use_id: null,
    error: "invalid_request",
    message: {
      id: `synthetic-refusal-${label}`,
      model: "<synthetic>",
      role: "assistant",
      content: [{ type: "text", text: "Prompt is too long" }],
      usage: ZERO_CLAUDE_USAGE,
    },
  } as unknown as SDKMessage);
  query.emit({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Prompt is too long",
    errors: [],
    num_turns: 0,
    terminal_reason: "prompt_too_long",
    usage: ZERO_CLAUDE_USAGE,
    session_id: PROMPT_TOO_LONG_SESSION_ID,
    uuid: `result-refusal-${label}`,
    user_message_uuid: promptUuid,
  } as unknown as SDKMessage);
}

/**
 * Start a user turn, refuse its prompt as too long, and return the recovery
 * `/compact` command Cafe queued in response. Runtime events are collected
 * until the single canonical `turn.completed`.
 */
const startPromptTooLongRecovery = (harness: ReturnType<typeof makeHarness>) =>
  Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const runtimeEventsFiber = yield* adapter.streamEvents.pipe(
      Stream.takeUntil((event) => event.type === "turn.completed"),
      Stream.runCollect,
      Effect.forkChild,
    );
    const session = yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: ProviderDriverKind.make("claudeAgent"),
      runtimeMode: "full-access",
    });
    const turn = yield* adapter.sendTurn({
      threadId: session.threadId,
      input: "summarize the repository",
      attachments: [],
    });
    const prompts = promptIteratorFor(harness.getLastCreateQueryInput());
    const original = yield* Effect.promise(() => nextPromptMessage(prompts));
    assert.equal(original.uuid as string | undefined, turn.turnId);

    harness.query.emit({
      type: "system",
      subtype: "init",
      capabilities: ["msg_lifecycle_v1"],
      session_id: PROMPT_TOO_LONG_SESSION_ID,
      uuid: "init-prompt-too-long",
    } as unknown as SDKMessage);
    harness.query.emit({
      type: "command_lifecycle",
      command_uuid: turn.turnId,
      state: "started",
      session_id: PROMPT_TOO_LONG_SESSION_ID,
      uuid: "lifecycle-original-started",
    } as unknown as SDKMessage);
    emitPromptTooLongRefusal(harness.query, turn.turnId, "original");
    harness.query.emit({
      type: "command_lifecycle",
      command_uuid: turn.turnId,
      state: "completed",
      session_id: PROMPT_TOO_LONG_SESSION_ID,
      uuid: "lifecycle-original-completed",
    } as unknown as SDKMessage);

    const compact = yield* Effect.promise(() => nextPromptMessage(prompts));
    assert.equal(promptMessageText(compact), "/compact");
    assert.notEqual(compact.uuid, original.uuid);
    // Host-generated: never attested as human keyboard input.
    assert.isUndefined((compact as { readonly origin?: unknown }).origin);
    const compactUuid = compact.uuid;
    if (compactUuid === undefined) {
      throw new Error("Expected a UUID-stamped recovery compact command.");
    }

    // The turn stays active while recovery runs.
    const recoveringSessions = yield* adapter.listSessions();
    assert.equal(recoveringSessions[0]?.status, "running");
    assert.equal(recoveringSessions[0]?.activeTurnId, turn.turnId);

    return { adapter, session, turn, prompts, original, compactUuid, runtimeEventsFiber };
  });

function emitCompactOutcome(
  query: FakeClaudeQuery,
  compactUuid: string,
  outcome: "success" | "failed",
): void {
  query.emit({
    type: "system",
    subtype: "status",
    status: "compacting",
    session_id: PROMPT_TOO_LONG_SESSION_ID,
    uuid: `status-compacting-${outcome}`,
  } as unknown as SDKMessage);
  query.emit({
    type: "system",
    subtype: "status",
    status: null,
    compact_result: outcome,
    ...(outcome === "failed" ? { compact_error: "compaction failed" } : {}),
    session_id: PROMPT_TOO_LONG_SESSION_ID,
    uuid: `status-compact-${outcome}`,
  } as unknown as SDKMessage);
  query.emit({
    type: "result",
    subtype: outcome === "success" ? "success" : "error_during_execution",
    is_error: outcome !== "success",
    ...(outcome === "success" ? { result: "" } : {}),
    errors: outcome === "success" ? [] : ["Compaction failed"],
    num_turns: 0,
    local_command: "/compact",
    usage: ZERO_CLAUDE_USAGE,
    session_id: PROMPT_TOO_LONG_SESSION_ID,
    uuid: `result-compact-${outcome}`,
    user_message_uuid: compactUuid,
  } as unknown as SDKMessage);
}

function runtimeEventMentionsPromptTooLong(event: ProviderRuntimeEvent): boolean {
  return (
    (event.type === "content.delta" ||
      event.type === "item.started" ||
      event.type === "item.updated" ||
      event.type === "item.completed") &&
    JSON.stringify(event.payload).toLowerCase().includes("prompt is too long")
  );
}

function claudeProjectDirectoryForTest(homePath: string, cwd: string): string {
  return path.join(homePath, ".claude", "projects", claudeProjectDirectoryName(path, cwd));
}

const THREAD_ID = ThreadId.make("thread-claude-1");
const RESUME_THREAD_ID = ThreadId.make("thread-claude-resume");

it.effect(
  "backpressures protected Claude output through the stalled daemon journal handoff",
  () => {
    const harness = makeHarness({ boundedHandoff: true });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const claude = ProviderDriverKind.make("claudeAgent");
      const releaseJournal = yield* Deferred.make<void>();
      const journalStalled = yield* Deferred.make<void>();
      const allTextSaved = yield* Deferred.make<void>();
      const received: string[] = [];
      const deltas = Array.from({ length: 64 }, (_, index) => `text-${index}`);
      const serviceLayer = makeProviderServiceLive({ boundedJournalHandoff: true }).pipe(
        Layer.provide(
          Layer.succeed(ProviderAdapterRegistry, makeAdapterRegistryMock({ [claude]: adapter })),
        ),
        Layer.provide(
          ProviderSessionDirectoryLive.pipe(
            Layer.provide(
              ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory)),
            ),
          ),
        ),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        assert.ok(provider.subscribeCanonicalEvents);
        const canonicalEvents = yield* provider.subscribeCanonicalEvents();
        yield* Stream.runForEach(canonicalEvents, (event) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(journalStalled, undefined);
            yield* Deferred.await(releaseJournal);
            if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
              received.push(event.payload.delta);
              if (received.length === deltas.length)
                yield* Deferred.succeed(allTextSaved, undefined);
            }
          }),
        ).pipe(Effect.forkChild);

        yield* provider.startSession(THREAD_ID, {
          threadId: THREAD_ID,
          provider: claude,
          providerInstanceId: defaultInstanceIdForDriver(claude),
          runtimeMode: "full-access",
        });
        yield* provider.sendTurn({
          threadId: THREAD_ID,
          input: "Test journal backpressure",
          attachments: [],
        });
        yield* Deferred.await(journalStalled);
        for (const [index, text] of deltas.entries()) {
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-session-pressure",
            uuid: `stream-pressure-${index}`,
            parent_tool_use_id: null,
            event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
          } as unknown as SDKMessage);
        }
        yield* TestClock.adjust("1 second");
        const blockedCount = harness.query.receivedMessages;
        assert.ok(blockedCount > 0 && blockedCount <= PROVIDER_ADAPTER_EVENT_QUEUE_CAPACITY + 6);
        yield* TestClock.adjust("1 second");
        assert.equal(harness.query.receivedMessages, blockedCount);
        assert.deepEqual(received, []);

        yield* Deferred.succeed(releaseJournal, undefined);
        yield* Deferred.await(allTextSaved);
        assert.deepEqual(received, deltas);
        assert.equal(harness.query.receivedMessages, deltas.length);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.provide(harness.layer));
  },
);

describe("Claude project directory encoding", () => {
  it("matches upstream punctuation replacement and bounded long-path hashing", () => {
    assert.equal(
      encodeClaudeProjectDirectoryName(String.raw`C:\Users\mike\work.dir`),
      "C--Users-mike-work-dir",
    );
    assert.equal(encodeClaudeProjectDirectoryName("a".repeat(201)), `${"a".repeat(200)}-rkvsv5`);
  });
});

describe("ClaudeAdapterLive", () => {
  it.effect("returns validation error for non-claude provider on startSession", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const result = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag !== "Failure") {
        return;
      }
      assert.deepEqual(
        result.failure,
        new ProviderAdapterValidationError({
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "startSession",
          issue: "Expected provider 'claudeAgent' but received 'codex'.",
        }),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("derives bypass permission mode from full-access runtime policy", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settingSources, ["user", "project", "local"]);
      assert.equal(createInput?.options.permissionMode, "bypassPermissions");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("loads Claude filesystem settings sources for SDK sessions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settingSources, ["user", "project", "local"]);
      // Approval-required requests manual mode explicitly: Claude Code
      // 2.1.283-2.1.302 made the omitted-mode default provider-dependent.
      assert.equal(createInput?.options.permissionMode, "default");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("injects the authenticated browser MCP only into in-memory query options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      const server = harness.getLastCreateQueryInput()?.options.mcpServers?.club_browser;
      assert.equal(harness.getLastCreateQueryInput()?.options.mcpServersDelivery, "initialize");
      assert.ok(server && server.type === "http");
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      assert.match(server.headers?.Authorization ?? "", /^Bearer [A-Za-z0-9_-]{40,}$/);
      assert.equal(server.headers?.["X-Cafe-Browser-Thread"], THREAD_ID);
      assert.equal(server.headers?.["X-Cafe-Browser-Provider"], "claudeAgent");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps Claude's preset prompt cacheable when ultra caching is enabled", () => {
    const harness = makeHarness({ claudeConfig: { ultraCaching: true } });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      assert.deepEqual(harness.getLastCreateQueryInput()?.options.systemPrompt, {
        type: "preset",
        preset: "claude_code",
        excludeDynamicSections: true,
        append: CLAUDE_ULTRA_CACHING_APPEND_PROMPT,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const ultraCaching of [false, true]) {
    it.effect(
      `appends native custom guidance without replacing Claude's preset (ultra caching ${ultraCaching})`,
      () => {
        const baseDir = mkdtempSync(path.join(os.tmpdir(), "club-native-claude-"));
        const harness = makeHarness({ baseDir, claudeConfig: { ultraCaching } });
        return Effect.gen(function* () {
          const { systemPromptPath } = yield* ServerConfig;
          mkdirSync(path.dirname(systemPromptPath), { recursive: true });
          writeFileSync(systemPromptPath, "  Follow the repository rules.  \n", "utf8");
          const adapter = yield* ClaudeAdapter;
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "approval-required",
          });
          const custom = "<user-instructions>\nFollow the repository rules.\n</user-instructions>";
          assert.deepEqual(harness.getLastCreateQueryInput()?.options.systemPrompt, {
            type: "preset",
            preset: "claude_code",
            ...(ultraCaching ? { excludeDynamicSections: true } : {}),
            append: ultraCaching ? `${CLAUDE_ULTRA_CACHING_APPEND_PROMPT}\n\n${custom}` : custom,
          });
          assert.equal(JSON.stringify(session).includes("Follow the repository rules."), false);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
          Effect.ensuring(Effect.sync(() => rmSync(baseDir, { recursive: true, force: true }))),
        );
      },
    );
  }

  it.effect("keeps an existing Claude session when the custom guidance file cannot be read", () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "club-unreadable-guidance-"));
    const harness = makeHarness({ baseDir });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const input = { threadId: THREAD_ID, runtimeMode: "approval-required" as const };
      yield* adapter.startSession(input);
      const { systemPromptPath } = yield* ServerConfig;
      mkdirSync(systemPromptPath, { recursive: true });
      const result = yield* adapter.startSession(input).pipe(Effect.exit);
      assert.equal(result._tag, "Failure");
      assert.equal(harness.query.closeCalls, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
      Effect.ensuring(Effect.sync(() => rmSync(baseDir, { recursive: true, force: true }))),
    );
  });

  it.effect(
    "leaves Claude's default system-prompt behavior intact when ultra caching is off",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "approval-required",
        });

        assert.deepEqual(harness.getLastCreateQueryInput()?.options.systemPrompt, {
          type: "preset",
          preset: "claude_code",
        });
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("uses bypass permissions for full-access claude sessions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "bypassPermissions");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("starts classifier-backed Claude auto mode without enabling bypass", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
        interactionMode: "auto",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "work autonomously",
        interactionMode: "auto",
        attachments: [],
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "auto");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards claude effort levels into query options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "effort", value: "max" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "max");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("defaults Claude query effort to high instead of model or CLI defaults", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5-1",
        ),
        runtimeMode: "full-access",
      });
      const options = harness.getLastCreateQueryInput()?.options;
      assert.equal(options?.effort, "high");
      assert.ok(options?.settings && typeof options.settings !== "string");
      assert.equal(options.settings.fastMode, false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("sends explicit fastMode false for a Fast selection while paid usage is off", () => {
    // Default provider settings keep `allowPaidUsage` off, so the saved Fast
    // choice must not reach the SDK as `fastMode: true`.
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [{ id: "fastMode", value: true }],
        ),
        runtimeMode: "full-access",
      });
      const options = harness.getLastCreateQueryInput()?.options;
      assert.ok(options?.settings && typeof options.settings !== "string");
      assert.equal(options.settings.fastMode, false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards a Fast selection once the instance allows paid usage", () => {
    const harness = makeHarness({ claudeConfig: { allowPaidUsage: true } });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [{ id: "fastMode", value: true }],
        ),
        runtimeMode: "full-access",
      });
      const options = harness.getLastCreateQueryInput()?.options;
      assert.ok(options?.settings && typeof options.settings !== "string");
      assert.equal(options.settings.fastMode, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("applies the paid-usage switch to Fable 5.2 Fast selections", () => {
    // Fable 5.2 is the first Fable model with native fast mode. It must follow
    // the same per-instance paid-usage gate as Opus.
    const run = (allowPaidUsage: boolean) => {
      const harness = makeHarness({ claudeConfig: { allowPaidUsage } });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-fable-5-2",
            [{ id: "fastMode", value: true }],
          ),
          runtimeMode: "full-access",
        });
        const options = harness.getLastCreateQueryInput()?.options;
        assert.equal(options?.effort, "high");
        assert.ok(options?.settings && typeof options.settings !== "string");
        assert.equal(options.settings.fastMode, allowPaidUsage);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    };
    return Effect.gen(function* () {
      yield* run(false);
      yield* run(true);
    });
  });

  it.effect(
    "binds smaller context or explicit 1M to each Claude query without changing effort",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        for (const model of [
          "claude-opus-5-5",
          "claude-fable-5-2",
          "claude-sonnet-5-5",
          "claude-haiku-5-5",
        ]) {
          for (const contextWindow of [undefined, "1m"] as const) {
            const threadId = ThreadId.make(`${model}-${contextWindow ?? "small"}`);
            yield* adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("claudeAgent"),
              modelSelection: createModelSelection(
                ProviderInstanceId.make("claudeAgent"),
                model,
                contextWindow ? [{ id: "contextWindow", value: contextWindow }] : [],
              ),
              runtimeMode: "full-access",
            });
            const options = harness.getLastCreateQueryInput()?.options;
            const expectedFlag = contextWindow === "1m" ? "0" : "1";
            assert.equal(options?.effort, "high");
            assert.equal(options?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT, expectedFlag);
            assert.ok(options?.env?.PATH);
            assert.ok(options?.settings && typeof options.settings !== "string");
            assert.equal(options.settings.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT, expectedFlag);
            yield* adapter.stopSession(threadId);
          }
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("uses Club defaults for missing or foreign-instance Claude selections", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      for (const modelSelection of [
        undefined,
        createModelSelection(ProviderInstanceId.make("other-claude"), "claude-opus-5-5", [
          { id: "effort", value: "max" },
          { id: "contextWindow", value: "1m" },
        ]),
      ]) {
        const threadId = ThreadId.make(modelSelection ? "foreign-selection" : "no-selection");
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          ...(modelSelection ? { modelSelection } : {}),
          runtimeMode: "full-access",
        });
        const options = harness.getLastCreateQueryInput()?.options;
        assert.equal(options?.model, "claude-sonnet-5-5");
        assert.equal(options?.effort, "high");
        assert.equal(options?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT, "1");
        yield* adapter.stopSession(threadId);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards cwd and additional directories into claude query options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        cwd: "/tmp/project",
        additionalDirectories: ["/tmp/docs", "/tmp/tools"],
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.additionalDirectories, [
        "/tmp/project",
        "/tmp/docs",
        "/tmp/tools",
      ]);
      assert.deepEqual(session.additionalDirectories, ["/tmp/docs", "/tmp/tools"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("runs Claude SDK sessions with the configured Claude HOME", () => {
    const harness = makeHarness({ claudeConfig: { homePath: "~/.claude-work" } });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.env?.HOME, path.join(os.homedir(), ".claude-work"));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it("resolves Claude model options without starting an SDK session", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const cases = [
      {
        name: "Opus 5 defaults to high effort and the smaller context",
        selection: createModelSelection(instanceId, "claude-opus-5"),
        expected: {
          model: "claude-opus-5",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Opus 5 supports max effort and fast mode",
        selection: createModelSelection(instanceId, "claude-opus-5", [
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
        ]),
        expected: {
          model: "claude-opus-5",
          effort: "max",
          context: 200000,
          settings: { fastMode: true },
        },
      },
      {
        name: "Opus 4.7 default effort",
        selection: createModelSelection(instanceId, "claude-opus-4-7"),
        expected: {
          model: "claude-opus-4-7",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Opus 4.7 explicit effort",
        selection: createModelSelection(instanceId, "claude-opus-4-7", [
          { id: "effort", value: "xhigh" },
        ]),
        expected: {
          model: "claude-opus-4-7",
          effort: "xhigh",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Fable 5 default effort and 1M context",
        selection: createModelSelection(instanceId, "claude-fable-5", [
          { id: "contextWindow", value: "1m" },
        ]),
        expected: {
          model: "claude-fable-5[1m]",
          effort: "high",
          context: 1000000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Sonnet unsupported max falls back",
        selection: createModelSelection(instanceId, "claude-sonnet-4-6", [
          { id: "effort", value: "max" },
        ]),
        expected: {
          model: "claude-sonnet-4-6",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Haiku ignores adaptive effort",
        selection: createModelSelection(instanceId, "claude-haiku-4-5", [
          { id: "effort", value: "high" },
        ]),
        expected: {
          model: "claude-haiku-4-5",
          effort: null,
          context: undefined,
          settings: { fastMode: false },
        },
      },
      {
        name: "Haiku supports thinking toggle",
        selection: createModelSelection(instanceId, "claude-haiku-4-5", [
          { id: "thinking", value: false },
        ]),
        expected: {
          model: "claude-haiku-4-5",
          effort: null,
          context: undefined,
          settings: { alwaysThinkingEnabled: false, fastMode: false },
        },
      },
      {
        name: "Sonnet ignores thinking toggle",
        selection: createModelSelection(instanceId, "claude-sonnet-4-6", [
          { id: "thinking", value: false },
        ]),
        expected: {
          model: "claude-sonnet-4-6",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Opus 4.8 supports fast mode",
        selection: createModelSelection(instanceId, "claude-opus-4-8", [
          { id: "fastMode", value: true },
        ]),
        expected: {
          model: "claude-opus-4-8",
          effort: "high",
          context: 200000,
          settings: { fastMode: true },
        },
      },
      {
        name: "Opus 5.5 explicit Fast off overrides CLI settings",
        selection: createModelSelection(instanceId, "claude-opus-5-5", [
          { id: "fastMode", value: false },
        ]),
        expected: {
          model: "claude-opus-5-5",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Opus 4.6 ignores removed fast mode",
        selection: createModelSelection(instanceId, "claude-opus-4-6", [
          { id: "fastMode", value: true },
        ]),
        expected: {
          model: "claude-opus-4-6",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Sonnet ignores fast mode",
        selection: createModelSelection(instanceId, "claude-sonnet-4-6", [
          { id: "fastMode", value: true },
        ]),
        expected: {
          model: "claude-sonnet-4-6",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Fable ultrathink uses max",
        selection: createModelSelection(instanceId, "claude-fable-5", [
          { id: "effort", value: "ultrathink" },
        ]),
        expected: {
          model: "claude-fable-5",
          effort: "max",
          context: 200000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Sonnet ultrathink caps at high",
        selection: createModelSelection(instanceId, "claude-sonnet-4-6", [
          { id: "effort", value: "ultrathink" },
        ]),
        expected: {
          model: "claude-sonnet-4-6",
          effort: "high",
          context: 200000,
          settings: { fastMode: false },
        },
      },
    ];

    for (const testCase of cases) {
      const resolved = resolveClaudeModelSessionOptions(testCase.selection);
      assert.equal(resolved.apiModelId, testCase.expected.model, testCase.name);
      assert.equal(resolved.effectiveEffort, testCase.expected.effort, testCase.name);
      assert.equal(resolved.selectedContextWindowTokens, testCase.expected.context, testCase.name);
      assert.deepEqual(
        resolved.settings as unknown,
        testCase.expected.settings as unknown,
        testCase.name,
      );
    }
  });

  it.effect("enables Claude SDK partial messages and subagent progress summaries", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.includePartialMessages, true);
      assert.equal(createInput?.options.agentProgressSummaries, true);
      assert.deepEqual(createInput?.options.settings, {
        fastMode: false,
        env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" },
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("marks streamed Cafe prompts as human-originated Claude input", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Check provider provenance",
        attachments: [],
      });

      const message = yield* Effect.promise(() =>
        readFirstPromptMessage(harness.getLastCreateQueryInput()),
      );
      assert.deepEqual(message?.origin, { kind: "human" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("runs ultrathink at the model's highest effort with the prompt keyword", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "effort", value: "ultrathink" }],
        ),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Investigate the edge cases",
        attachments: [],
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "effort", value: "ultrathink" }],
        ),
      });

      const createInput = harness.getLastCreateQueryInput();
      // Ultrathink is the top tier: highest concrete CLI effort (max on
      // Fable 5) plus the upstream deeper-reasoning prompt keyword.
      assert.equal(createInput?.options.effort, "max");
      const promptText = yield* Effect.promise(() => readFirstPromptText(createInput));
      assert.equal(promptText, "Ultrathink:\nInvestigate the edge cases");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("embeds image attachments in Claude user messages", () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "claude-attachments-"));
    const harness = makeHarness({
      cwd: "/tmp/project-claude-attachments",
      baseDir,
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          rmSync(baseDir, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;
      const { attachmentsDir } = yield* ServerConfig;

      const attachment = {
        type: "image" as const,
        id: "thread-claude-attachment-12345678-1234-1234-1234-123456789abc",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 4,
      };
      const attachmentPath = path.join(attachmentsDir, attachmentRelativePath(attachment));
      mkdirSync(path.dirname(attachmentPath), { recursive: true });
      writeFileSync(attachmentPath, Uint8Array.from([1, 2, 3, 4]));

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "What's in this image?",
        attachments: [attachment],
      });

      const createInput = harness.getLastCreateQueryInput();
      const promptMessage = yield* Effect.promise(() => readFirstPromptMessage(createInput));
      assert.isDefined(promptMessage);
      assert.deepEqual(promptMessage?.message.content, [
        {
          type: "text",
          text: "What's in this image?",
        },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: "AQIDBA==",
          },
        },
      ]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("queues Claude steer input into the active streaming prompt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      assert.equal(adapter.capabilities.liveSteer, "supported");

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first prompt",
        attachments: [],
      });
      const steered = yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "follow-up while active",
        attachments: [],
      });

      assert.equal(steered.turnId, turn.turnId);
      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      assert.equal(promptMessageText(messages[0]), "first prompt");
      assert.equal(promptMessageText(messages[1]), "follow-up while active");
      // Claude Code's interactive correction path is a streamed user message,
      // not an interrupt followed by a replacement turn. A regression here
      // would cancel the running tool, collapse Cafe's work log, and reset the
      // active-turn timer before Claude had incorporated the correction.
      assert.deepEqual(harness.query.interruptCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps one Cafe turn active across a queued Claude follow-up", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "finish the original task",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "incorporate this follow-up",
        attachments: [],
      });

      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const firstMessageUuid = messages[0]?.uuid;
      const followUpMessageUuid = messages[1]?.uuid;
      assert.isString(firstMessageUuid);
      assert.isString(followUpMessageUuid);
      if (firstMessageUuid === undefined || followUpMessageUuid === undefined) {
        throw new Error("Expected UUID-stamped Claude prompts.");
      }

      harness.query.emit({
        type: "system",
        subtype: "init",
        capabilities: ["msg_lifecycle_v1"],
        session_id: "claude-session-follow-up",
        uuid: "init-follow-up",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: firstMessageUuid,
        state: "started",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-first-started",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: followUpMessageUuid,
        state: "queued",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-follow-up-queued",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "assistant",
        session_id: "claude-session-follow-up",
        uuid: "assistant-first-segment",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-first-segment",
          content: [{ type: "text", text: "Original segment complete." }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["transient first-segment failure"],
        session_id: "claude-session-follow-up",
        uuid: "result-first-segment",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const activeSessions = yield* adapter.listSessions();
      assert.equal(activeSessions[0]?.status, "running");
      assert.equal(activeSessions[0]?.activeTurnId, turn.turnId);
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);

      // The real CLI emits the result before retiring the completed command,
      // then immediately promotes the queued UUID. These lifecycle frames must
      // not create a second synthetic Cafe turn or close the original turn.
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: firstMessageUuid,
        state: "completed",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-first-completed",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: followUpMessageUuid,
        state: "started",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-follow-up-started",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "assistant",
        session_id: "claude-session-follow-up",
        uuid: "assistant-follow-up-segment",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-follow-up-segment",
          content: [{ type: "text", text: "Follow-up incorporated." }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "claude-session-follow-up",
        uuid: "result-follow-up-segment",
        user_message_uuid: followUpMessageUuid,
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const completedSessions = yield* adapter.listSessions();
      assert.equal(completedSessions[0]?.status, "ready");
      assert.equal(completedSessions[0]?.activeTurnId, undefined);
      const snapshot = yield* adapter.readThread(session.threadId);
      assert.equal(snapshot.turns.length, 1);
      assert.equal(snapshot.turns[0]?.id, turn.turnId);
      assert.equal(snapshot.turns[0]?.items.length, 2);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("completes one Cafe turn for a coalesced Claude follow-up batch", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first batch message",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "coalesced follow-up",
        attachments: [],
      });

      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const firstMessageUuid = messages[0]?.uuid;
      const followUpMessageUuid = messages[1]?.uuid;
      if (firstMessageUuid === undefined || followUpMessageUuid === undefined) {
        throw new Error("Expected UUID-stamped Claude prompts.");
      }

      // Claude can dequeue several queued UUIDs into one model turn. Both
      // lifecycle entries become started before the shared assistant/result
      // segment, and the non-representative UUID completes afterward.
      for (const [commandUuid, uuid] of [
        [firstMessageUuid, "lifecycle-coalesced-first-started"],
        [followUpMessageUuid, "lifecycle-coalesced-follow-up-started"],
      ] as const) {
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: commandUuid,
          state: "started",
          session_id: "claude-session-coalesced-follow-up",
          uuid,
        } as unknown as SDKMessage);
      }
      harness.query.emit({
        type: "assistant",
        session_id: "claude-session-coalesced-follow-up",
        uuid: "assistant-coalesced-follow-up",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-coalesced-follow-up",
          content: [{ type: "text", text: "Both messages handled together." }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "claude-session-coalesced-follow-up",
        uuid: "result-coalesced-follow-up",
        user_message_uuid: firstMessageUuid,
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.equal((yield* adapter.listSessions())[0]?.status, "running");

      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: followUpMessageUuid,
        state: "completed",
        session_id: "claude-session-coalesced-follow-up",
        uuid: "lifecycle-coalesced-follow-up-completed",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const completedSessions = yield* adapter.listSessions();
      assert.equal(completedSessions[0]?.status, "ready");
      assert.equal(completedSessions[0]?.activeTurnId, undefined);
      const snapshot = yield* adapter.readThread(session.threadId);
      assert.equal(snapshot.turns.length, 1);
      assert.equal(snapshot.turns[0]?.id, turn.turnId);
      assert.equal(snapshot.turns[0]?.items.length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "tracks Claude command lifecycle and cancels only Cafe-owned interrupt survivors",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "first prompt",
          attachments: [],
        });
        yield* adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: turn.turnId,
          input: "queued steer",
          attachments: [],
        });

        const messages = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 2),
        );
        const firstMessageUuid = messages[0]?.uuid;
        const steerMessageUuid = messages[1]?.uuid;
        assert.isString(firstMessageUuid);
        assert.isString(steerMessageUuid);
        assert.notEqual(firstMessageUuid, steerMessageUuid);
        if (firstMessageUuid === undefined || steerMessageUuid === undefined) {
          throw new Error("Expected Cafe to UUID-stamp both Claude prompt messages.");
        }

        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: firstMessageUuid,
          state: "started",
          uuid: "command-lifecycle-started",
          session_id: "claude-session-lifecycle",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: steerMessageUuid,
          state: "queued",
          uuid: "command-lifecycle-queued",
          session_id: "claude-session-lifecycle",
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        harness.query.interruptResponse = {
          still_queued: [steerMessageUuid, "claude-internal-command"],
        };
        yield* adapter.interruptTurn(session.threadId, turn.turnId);

        assert.equal(harness.query.interruptCalls.length, 1);
        assert.deepEqual(harness.query.cancelAsyncMessageCalls, [steerMessageUuid]);
        assert.equal(harness.query.closeCalls, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("accepts queued UUIDs cancelled atomically by a Claude interrupt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first prompt",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "queued steer",
        attachments: [],
      });

      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const firstMessageUuid = messages[0]?.uuid;
      const steerMessageUuid = messages[1]?.uuid;
      assert.isString(firstMessageUuid);
      assert.isString(steerMessageUuid);
      if (firstMessageUuid === undefined || steerMessageUuid === undefined) {
        throw new Error("Expected Cafe to UUID-stamp both Claude prompt messages.");
      }

      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: firstMessageUuid,
        state: "started",
        uuid: "atomic-command-lifecycle-started",
        session_id: "claude-session-atomic-cancel",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: steerMessageUuid,
        state: "queued",
        uuid: "atomic-command-lifecycle-queued",
        session_id: "claude-session-atomic-cancel",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      harness.query.interruptResponse = {
        still_queued: [],
        cancelled: [steerMessageUuid, "claude-internal-command"],
      };
      yield* adapter.interruptTurn(session.threadId, turn.turnId);

      assert.equal(harness.query.interruptCalls.length, 1);
      assert.deepEqual(harness.query.cancelAsyncMessageCalls, []);
      assert.equal(harness.query.closeCalls, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("bounds Claude Stop while preserving its exact late receipt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({ threadId: session.threadId, input: "First prompt" });
      const steer = {
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "Queued follow-up",
      };
      yield* adapter.steerTurn(steer);
      const prompts = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const steerUuid = prompts[1]?.uuid;
      assert.isDefined(steerUuid);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: turn.turnId,
        state: "started",
        session_id: "claude-stop-late",
        uuid: "first-prompt-started",
      } as unknown as SDKMessage);
      const receipt = Promise.withResolvers<SDKControlInterruptResponse>();
      harness.query.interruptResponse = receipt.promise;
      const stop = () => adapter.interruptTurn(session.threadId, turn.turnId).pipe(Effect.flip);
      const first = yield* stop().pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      assert.equal(harness.query.interruptCalls.length, 1);
      const duplicate = yield* stop().pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");

      for (const error of [yield* Fiber.join(first), yield* Fiber.join(duplicate), yield* stop()]) {
        assert.instanceOf(error, ProviderAdapterRequestError);
        assert.equal(error.detail, "Stop confirmation pending");
      }
      const newSteer = yield* adapter
        .steerTurn({ ...steer, input: "New instructions" })
        .pipe(Effect.flip);
      assert.instanceOf(newSteer, ProviderAdapterRequestError);
      assert.equal(newSteer.detail, "Stop confirmation pending");
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);

      // A late failed cancellation also leaves the native session running.
      harness.query.cancelAsyncMessageResult = false;
      receipt.resolve({ still_queued: [String(steerUuid), "unowned-command"] });
      yield* TestClock.adjust(1);
      assert.equal(harness.query.interruptCalls.length, 1);
      assert.deepEqual(harness.query.cancelAsyncMessageCalls, [steerUuid]);
      const afterReceipt = yield* adapter.steerTurn(steer).pipe(Effect.flip);
      assert.instanceOf(afterReceipt, ProviderAdapterRequestError);
      assert.equal(afterReceipt.detail, "Stop confirmation pending");
      const next = yield* adapter
        .sendTurn({ threadId: session.threadId, input: "Next prompt" })
        .pipe(Effect.flip);
      assert.instanceOf(next, ProviderAdapterRequestError);
      assert.equal(next.detail, "Stop confirmation pending");
      assert.equal(harness.query.closeCalls, 0);
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "compacts and retries a prompt Claude refused as too long exactly once, then completes",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { adapter, session, turn, prompts, original, compactUuid, runtimeEventsFiber } =
          yield* startPromptTooLongRecovery(harness);

        emitCompactOutcome(harness.query, compactUuid, "success");
        const retry = yield* Effect.promise(() => nextPromptMessage(prompts));
        assert.notEqual(retry.uuid, original.uuid);
        assert.notEqual(retry.uuid, compactUuid);
        // The retry is the operator's original input, byte-identical, still
        // attested as human input.
        assert.deepEqual(retry.message, original.message);
        assert.deepEqual(
          (retry as { readonly origin?: unknown }).origin,
          (original as { readonly origin?: unknown }).origin,
        );
        assert.deepEqual((retry as { readonly origin?: unknown }).origin, { kind: "human" });

        harness.query.emit({
          type: "assistant",
          session_id: PROMPT_TOO_LONG_SESSION_ID,
          uuid: "assistant-retry",
          parent_tool_use_id: null,
          message: {
            id: "assistant-message-retry",
            content: [{ type: "text", text: "Repository summary ready." }],
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Repository summary ready.",
          errors: [],
          num_turns: 1,
          session_id: PROMPT_TOO_LONG_SESSION_ID,
          uuid: "result-retry",
          user_message_uuid: retry.uuid,
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        const completions = runtimeEvents.filter((event) => event.type === "turn.completed");
        assert.equal(completions.length, 1);
        const completed = completions[0];
        if (completed?.type === "turn.completed") {
          assert.equal(completed.turnId, turn.turnId);
          assert.equal(completed.payload.state, "completed");
        }
        assert.equal(
          runtimeEvents.some((event) => event.type === "runtime.error"),
          false,
        );
        assert.equal(runtimeEvents.some(runtimeEventMentionsPromptTooLong), false);
        assert.equal(
          runtimeEvents.some(
            (event) =>
              event.type === "runtime.warning" &&
              event.payload.message === CLAUDE_CONTEXT_RECOVERY_STARTED_WARNING,
          ),
          true,
        );
        const snapshot = yield* adapter.readThread(session.threadId);
        assert.equal(
          JSON.stringify(snapshot.turns).toLowerCase().includes("prompt is too long"),
          false,
        );
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
        assert.isUndefined(yield* Effect.promise(() => nextPromptMessageWithin(prompts, 50)));
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("fails with actionable guidance when the compacted retry is refused again", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { turn, prompts, compactUuid, runtimeEventsFiber } =
        yield* startPromptTooLongRecovery(harness);

      emitCompactOutcome(harness.query, compactUuid, "success");
      const retry = yield* Effect.promise(() => nextPromptMessage(prompts));
      const retryUuid = retry.uuid;
      if (retryUuid === undefined) {
        throw new Error("Expected a UUID-stamped retry prompt.");
      }
      emitPromptTooLongRefusal(harness.query, retryUuid, "retry");

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.turnId, turn.turnId);
        assert.equal(completed.payload.state, "failed");
        assert.equal(completed.payload.errorMessage, CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE);
      }
      const runtimeErrors = runtimeEvents.filter((event) => event.type === "runtime.error");
      assert.equal(runtimeErrors.length, 1);
      if (runtimeErrors[0]?.type === "runtime.error") {
        assert.equal(runtimeErrors[0].payload.message, CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE);
      }
      assert.equal(runtimeEvents.some(runtimeEventMentionsPromptTooLong), false);
      // A context refusal is not an authentication failure: keep the session.
      assert.equal(harness.query.closeCalls, 0);
      // Never loop: no second compaction and no third prompt.
      assert.isUndefined(yield* Effect.promise(() => nextPromptMessageWithin(prompts, 50)));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("fails with actionable guidance when recovery compaction fails", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { turn, prompts, compactUuid, runtimeEventsFiber } =
        yield* startPromptTooLongRecovery(harness);

      emitCompactOutcome(harness.query, compactUuid, "failed");

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.turnId, turn.turnId);
        assert.equal(completed.payload.state, "failed");
        assert.equal(completed.payload.errorMessage, CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE);
      }
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.error" &&
            event.payload.message === CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE,
        ),
        true,
      );
      assert.equal(harness.query.closeCalls, 0);
      // The refused prompt is not retried after a failed compaction.
      assert.isUndefined(yield* Effect.promise(() => nextPromptMessageWithin(prompts, 50)));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("cancels context-window recovery on an explicit interrupt without retrying", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { adapter, session, turn, prompts, compactUuid, runtimeEventsFiber } =
        yield* startPromptTooLongRecovery(harness);

      harness.query.interruptResponse = {
        still_queued: [],
        cancelled: [compactUuid],
      };
      yield* adapter.interruptTurn(session.threadId, turn.turnId);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.turnId, turn.turnId);
        assert.equal(completed.payload.state, "interrupted");
      }
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.error"),
        false,
      );
      assert.equal(harness.query.interruptCalls.length, 1);
      assert.deepEqual(harness.query.cancelAsyncMessageCalls, []);
      assert.equal(harness.query.closeCalls, 0);

      // A late compact success after Stop must not resurrect the refused prompt.
      emitCompactOutcome(harness.query, compactUuid, "success");
      assert.isUndefined(yield* Effect.promise(() => nextPromptMessageWithin(prompts, 50)));
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions[0]?.activeTurnId, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps ordinary Claude execution errors on the existing failure path", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run the migration",
        attachments: [],
      });
      const prompts = promptIteratorFor(harness.getLastCreateQueryInput());
      yield* Effect.promise(() => nextPromptMessage(prompts));

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["Tool execution crashed"],
        num_turns: 3,
        usage: { input_tokens: 1200, output_tokens: 80 },
        session_id: "claude-session-ordinary-error",
        uuid: "result-ordinary-error",
        user_message_uuid: turn.turnId,
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.payload.state, "failed");
        assert.equal(completed.payload.errorMessage, "Tool execution crashed");
      }
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.error" && event.payload.message === "Tool execution crashed",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message === CLAUDE_CONTEXT_RECOVERY_STARTED_WARNING,
        ),
        false,
      );
      assert.equal(harness.query.closeCalls, 0);
      assert.isUndefined(yield* Effect.promise(() => nextPromptMessageWithin(prompts, 50)));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("rejects Claude steer input for a stale active turn id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first prompt",
        attachments: [],
      });

      const exit = yield* Effect.exit(
        adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: "turn-stale" as never,
          input: "wrong turn",
          attachments: [],
        }),
      );
      assert.isTrue(exit._tag === "Failure");
      if (exit._tag === "Failure") {
        assert.include(String(exit.cause), "active turn mismatch");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not close an active user turn when sendTurn is called directly", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const activeTurn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "keep this turn running",
        attachments: [],
      });
      const secondSendExit = yield* Effect.exit(
        adapter.sendTurn({
          threadId: session.threadId,
          input: "this must use the queued follow-up path",
          attachments: [],
        }),
      );

      assert.equal(secondSendExit._tag, "Failure");
      if (secondSendExit._tag === "Failure") {
        assert.include(String(secondSendExit.cause), "turn/steer");
      }

      const activeSessions = yield* adapter.listSessions();
      assert.equal(activeSessions[0]?.status, "running");
      assert.equal(activeSessions[0]?.activeTurnId, activeTurn.turnId);
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude stream/runtime messages to canonical provider runtime events", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-5",
        },
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-0",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-3",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: {
              command: "ls",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-4",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-1",
        uuid: "assistant-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-1",
          content: [{ type: "text", text: "Hi" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-1",
        uuid: "result-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.completed",
          "turn.completed",
        ],
      );

      const turnStarted = runtimeEvents[3];
      assert.equal(turnStarted?.type, "turn.started");
      if (turnStarted?.type === "turn.started") {
        assert.equal(String(turnStarted.turnId), String(turn.turnId));
      }

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Hi");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "command_execution");
      }

      const assistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      assert.equal(
        assistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          assistantCompletedIndex < toolStartedIndex,
        true,
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "completed");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "retires stale Claude sessions and suppresses synthetic assistant text on 401 auth failures",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        harness.query.emit({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 10,
          retry_delay_ms: 510,
          error_status: 401,
          error: "authentication_failed",
          session_id: "stale-claude-session",
          uuid: "api-retry-auth-failure",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "assistant",
          session_id: "stale-claude-session",
          uuid: "assistant-auth-failure",
          parent_tool_use_id: null,
          error: "authentication_failed",
          message: {
            id: "synthetic-auth-failure",
            model: "<synthetic>",
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
              },
            ],
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: 401,
          result: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
          errors: [],
          session_id: "stale-claude-session",
          uuid: "result-auth-failure",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.equal(
          runtimeEvents.some((event) => event.type === "content.delta"),
          false,
        );

        const completed = runtimeEvents.find((event) => event.type === "turn.completed");
        assert.equal(completed?.type, "turn.completed");
        if (completed?.type === "turn.completed") {
          assert.equal(String(completed.turnId), String(turn.turnId));
          assert.equal(completed.payload.state, "failed");
          assert.include(
            String(completed.payload.errorMessage),
            "Invalid authentication credentials",
          );
        }

        assert.equal(
          runtimeEvents.some((event) => event.type === "session.exited"),
          true,
        );
        assert.equal(harness.query.closeCalls, 1);
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("retires Claude sessions when the SDK reports an account hold", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "session.exited"),
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "assistant",
        session_id: "held-claude-session",
        uuid: "assistant-account-on-hold",
        parent_tool_use_id: null,
        error: "account_on_hold",
        message: {
          id: "synthetic-account-on-hold",
          model: "<synthetic>",
          role: "assistant",
          content: [{ type: "text", text: "This account is on hold." }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [],
        session_id: "held-claude-session",
        uuid: "result-account-on-hold",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.equal(
        runtimeEvents.some((event) => event.type === "content.delta"),
        false,
      );
      const completed = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(completed.payload.state, "failed");
        assert.include(String(completed.payload.errorMessage), "account is on hold");
      }
      assert.equal(harness.query.closeCalls, 1);
      assert.deepEqual(yield* adapter.listSessions(), []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("notifies the driver when a Claude turn fails with an auth error", () => {
    const authStatusChanged = Effect.runSync(Deferred.make<boolean>());
    const harness = makeHarness({
      onAuthStatusChanged: (failed) =>
        Deferred.succeed(authStatusChanged, failed).pipe(Effect.asVoid),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 401,
        result: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
        errors: [],
        session_id: "stale-claude-session",
        uuid: "result-auth-failure",
      } as unknown as SDKMessage);
      assert.equal(yield* Deferred.await(authStatusChanged), true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("clears the driver auth-failure signal when a Claude turn completes", () => {
    const authStatusChanged = Effect.runSync(Deferred.make<boolean>());
    const harness = makeHarness({
      onAuthStatusChanged: (failed) =>
        Deferred.succeed(authStatusChanged, failed).pipe(Effect.asVoid),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 5,
        duration_api_ms: 5,
        num_turns: 1,
        result: "All good.",
        session_id: "fresh-claude-session",
        uuid: "result-auth-recovered",
      } as unknown as SDKMessage);
      assert.equal(yield* Deferred.await(authStatusChanged), false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude reasoning deltas, streamed tool inputs, and tool results", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 11).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-thinking",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "thinking_delta",
            thinking: "Let",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-grep-1",
            name: "Grep",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-input-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json: '{"pattern":"foo","path":"src"}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-tool-streams",
        uuid: "user-tool-result",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-grep-1",
              content: "src/example.ts:1:foo",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-tool-streams",
        uuid: "result-tool-streams",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.started",
          "item.updated",
          "item.updated",
          "item.completed",
          "turn.completed",
        ],
      );

      const reasoningDelta = runtimeEvents.find(
        (event) => event.type === "content.delta" && event.payload.streamKind === "reasoning_text",
      );
      assert.equal(reasoningDelta?.type, "content.delta");
      if (reasoningDelta?.type === "content.delta") {
        assert.equal(reasoningDelta.payload.delta, "Let");
        assert.equal(String(reasoningDelta.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "dynamic_tool_call");
      }

      const toolInputUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { input?: { pattern?: string; path?: string } } | undefined)?.input
            ?.pattern === "foo",
      );
      assert.equal(toolInputUpdated?.type, "item.updated");
      if (toolInputUpdated?.type === "item.updated") {
        assert.deepEqual(toolInputUpdated.payload.data, {
          toolName: "Grep",
          input: {
            pattern: "foo",
            path: "src",
          },
        });
      }

      const toolResultUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { result?: { tool_use_id?: string } } | undefined)?.result
            ?.tool_use_id === "tool-grep-1",
      );
      assert.equal(toolResultUpdated?.type, "item.updated");
      if (toolResultUpdated?.type === "item.updated") {
        assert.equal(
          (
            toolResultUpdated.payload.data as {
              result?: { content?: string };
            }
          ).result?.content,
          "src/example.ts:1:foo",
        );
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("falls back to a default plan step label for blank TodoWrite content", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-todo-1",
            name: "TodoWrite",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-input",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json:
              '{"todos":[{"content":"   ","status":"in_progress"},{"content":"Ship it","status":"completed"}]}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-todo-plan",
        uuid: "result-todo-plan",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const planUpdated = runtimeEvents.find((event) => event.type === "turn.plan.updated");
      assert.equal(planUpdated?.type, "turn.plan.updated");
      if (planUpdated?.type === "turn.plan.updated") {
        assert.equal(String(planUpdated.turnId), String(turn.turnId));
        assert.deepEqual(planUpdated.payload.plan, [
          { step: "Task", status: "inProgress" },
          { step: "Ship it", status: "completed" },
        ]);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies Claude Task tool invocations as collaboration agent work", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate this",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-task",
        uuid: "stream-task-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-task-1",
            name: "Task",
            input: {
              description: "Review the database layer",
              prompt: "Audit the SQL changes",
              subagent_type: "code-reviewer",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-task",
        uuid: "assistant-task-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-task-1",
          content: [{ type: "text", text: "Delegated" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-task",
        uuid: "result-task-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "collab_agent_tool_call");
        assert.equal(toolStarted.payload.title, "Subagent task");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("attributes a sub-agent's tool call to its delegating Agent tool", () => {
    // Agent SDK 0.3.216 forwards a sub-agent's tool_use blocks into the parent
    // stream by default, tagged with `parent_tool_use_id`. Without carrying
    // that id, delegated work is indistinguishable from the orchestrator's own.
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate this",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-subagent",
        uuid: "stream-subagent-1",
        parent_tool_use_id: "toolu_parent_agent_1",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-subagent-read-1",
            name: "Read",
            input: { file_path: "M:/repo/apps/web/src/spread.ts" },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-subagent",
        uuid: "result-subagent-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        const data = toolStarted.payload.data as Record<string, unknown>;
        assert.equal(data.parentToolUseId, "toolu_parent_agent_1");
        assert.equal(data.toolName, "Read");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("isolates colliding tool block indexes between orchestrator and sub-agent", () => {
    // The Agent SDK forwards a sub-agent's tool_use/tool_result blocks into the
    // parent stream with their own block indexes, which restart at 0 per nested
    // turn. While in-flight tools were keyed by the raw block index, a
    // sub-agent's block 0 clobbered the orchestrator's block 0: the parent's
    // input deltas landed on the child's entry and the parent tool_use was
    // orphaned instead of completing with its own result.
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate the review",
        attachments: [],
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      // The orchestrator opens block 0.
      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-block-collision",
        uuid: "stream-main-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "main-tool-1",
            name: "Read",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      // The sub-agent opens its own block 0 in the same forwarded stream.
      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-block-collision",
        uuid: "stream-nested-tool-start",
        parent_tool_use_id: "toolu_parent_agent_2",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "nested-tool-1",
            name: "Grep",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      // Interleaved input deltas, both on block index 0.
      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-block-collision",
        uuid: "stream-main-tool-input",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: '{"file_path":"main.ts"}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-block-collision",
        uuid: "stream-nested-tool-input",
        parent_tool_use_id: "toolu_parent_agent_2",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: '{"pattern":"nested"}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-block-collision",
        uuid: "stream-nested-tool-stop",
        parent_tool_use_id: "toolu_parent_agent_2",
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-block-collision",
        uuid: "stream-main-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-block-collision",
        uuid: "user-nested-tool-result",
        parent_tool_use_id: "toolu_parent_agent_2",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "nested-tool-1",
              content: "nested result",
              is_error: false,
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-block-collision",
        uuid: "user-main-tool-result",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "main-tool-1",
              content: "main result",
              is_error: false,
            },
          ],
        },
      } as unknown as SDKMessage);

      for (let index = 0; index < 12; index += 1) {
        yield* Effect.yieldNow;
      }

      const mainStarted = runtimeEvents.find(
        (event) => event.type === "item.started" && String(event.itemId) === "main-tool-1",
      );
      assert.equal(mainStarted?.type, "item.started");
      if (mainStarted?.type === "item.started") {
        const data = mainStarted.payload.data as Record<string, unknown>;
        assert.equal(data.toolName, "Read");
        assert.equal("parentToolUseId" in data, false);
      }

      const nestedStarted = runtimeEvents.find(
        (event) => event.type === "item.started" && String(event.itemId) === "nested-tool-1",
      );
      assert.equal(nestedStarted?.type, "item.started");
      if (nestedStarted?.type === "item.started") {
        const data = nestedStarted.payload.data as Record<string, unknown>;
        assert.equal(data.toolName, "Grep");
        assert.equal(data.parentToolUseId, "toolu_parent_agent_2");
      }

      // Both calls resolve, and neither borrows the other's streamed input or
      // tool_result payload.
      const completedItemIds = runtimeEvents
        .filter((event) => event.type === "item.completed")
        .map((event) => String(event.itemId));
      assert.deepEqual([...completedItemIds].sort(), ["main-tool-1", "nested-tool-1"]);

      const mainCompleted = runtimeEvents.find(
        (event) => event.type === "item.completed" && String(event.itemId) === "main-tool-1",
      );
      assert.equal(mainCompleted?.type, "item.completed");
      if (mainCompleted?.type === "item.completed") {
        assert.equal(mainCompleted.payload.status, "completed");
        const data = mainCompleted.payload.data as {
          readonly toolName?: string;
          readonly input?: Record<string, unknown>;
          readonly result?: Record<string, unknown>;
        };
        assert.equal(data.toolName, "Read");
        assert.deepEqual(data.input, { file_path: "main.ts" });
        assert.equal(data.result?.content, "main result");
      }

      const nestedCompleted = runtimeEvents.find(
        (event) => event.type === "item.completed" && String(event.itemId) === "nested-tool-1",
      );
      assert.equal(nestedCompleted?.type, "item.completed");
      if (nestedCompleted?.type === "item.completed") {
        assert.equal(nestedCompleted.payload.status, "completed");
        const data = nestedCompleted.payload.data as {
          readonly toolName?: string;
          readonly input?: Record<string, unknown>;
          readonly result?: Record<string, unknown>;
        };
        assert.equal(data.toolName, "Grep");
        assert.deepEqual(data.input, { pattern: "nested" });
        assert.equal(data.result?.content, "nested result");
      }

      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("leaves an orchestrator tool call unattributed", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "read it yourself",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-orchestrator",
        uuid: "stream-orchestrator-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-orchestrator-read-1",
            name: "Read",
            input: { file_path: "M:/repo/apps/web/src/spread.ts" },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-orchestrator",
        uuid: "result-orchestrator-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        const data = toolStarted.payload.data as Record<string, unknown>;
        assert.equal("parentToolUseId" in data, false);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not mistake an MCP tool name containing agent for a delegation", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Look up the current browser user agent.",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-mcp-agent-name",
        uuid: "stream-mcp-agent-name",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "mcp_tool_use",
            id: "tool-mcp-agent-name",
            name: "mcp__browser__user_agent_lookup",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-mcp-agent-name",
        uuid: "assistant-mcp-agent-name",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-mcp-agent-name",
          content: [{ type: "text", text: "Done" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-mcp-agent-name",
        uuid: "result-mcp-agent-name",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "mcp_tool_call");
        assert.equal(toolStarted.payload.title, "MCP tool call");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("treats user-aborted Claude results as interrupted without a runtime error", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        errors: ["Error: Request was aborted."],
        stop_reason: "tool_use",
        session_id: "sdk-session-abort",
        uuid: "result-abort",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "turn.completed",
        ],
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Error: Request was aborted.");
        assert.equal(turnCompleted.payload.stopReason, "tool_use");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes the session when the Claude stream aborts after a turn starts", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.fail(new Error("All fibers interrupted without error"));

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "turn.completed",
          "session.exited",
        ],
      );

      const turnCompleted = runtimeEvents[4];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Claude runtime interrupted.");
      }

      const sessionExited = runtimeEvents[5];
      assert.equal(sessionExited?.type, "session.exited");

      assert.equal(yield* adapter.hasSession(THREAD_ID), false);
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.length, 0);
      assert.equal(harness.query.closeCalls, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const operation of ["stop", "replace"] as const) {
    it.effect(`closes a real pending SDK generator before ${operation} joins its reader`, () => {
      const query = new PendingReadClaudeQuery();
      const replacement = new PendingReadClaudeQuery();
      let creations = 0;
      const layer = Layer.effect(
        ClaudeAdapter,
        makeClaudeAdapter(decodeClaudeSettings({}), {
          createQuery: () => (++creations === 1 ? query : replacement),
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const input = { threadId: THREAD_ID, runtimeMode: "full-access" as const };
        yield* adapter.startSession(input);
        yield* Effect.promise(() => query.readStarted);
        const retirement = yield* (
          operation === "stop" ? adapter.stopSession(THREAD_ID) : adapter.startSession(input)
        ).pipe(Effect.forkChild);
        if (operation === "replace") {
          // Replacement reads the custom instructions from disk first. Wait
          // for its actual reader instead of treating mocked time as I/O completion.
          yield* Effect.promise(() => replacement.readStarted);
          yield* Fiber.join(retirement);
        } else {
          yield* TestClock.adjust("100 millis");
          assert.notEqual(retirement.pollUnsafe(), undefined);
        }
        assert.equal(query.readerFinished, true);
        assert.equal(query.closeCalls, 1);
        assert.equal(creations, operation === "stop" ? 1 : 2);
        yield* Fiber.join(retirement);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            query.failClose = false;
            query.close();
            query.releaseRetirement();
            replacement.close();
            replacement.releaseRetirement();
          }),
        ),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(layer),
      );
    });
  }

  it.effect(
    "retains a query after failed close and retries its exact retirement before replacement",
    () => {
      const query = new PendingReadClaudeQuery();
      let creations = 0;
      const layer = Layer.effect(
        ClaudeAdapter,
        makeClaudeAdapter(decodeClaudeSettings({}), {
          createQuery: () => (++creations === 1 ? query : new FakeClaudeQuery()),
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const input = { threadId: THREAD_ID, runtimeMode: "full-access" as const };
        yield* adapter.startSession(input);
        yield* Effect.promise(() => query.readStarted);
        query.failClose = true;
        assert.equal((yield* Effect.exit(adapter.stopSession(THREAD_ID)))._tag, "Failure");
        assert.equal((yield* Effect.exit(adapter.startSession(input)))._tag, "Failure");
        assert.equal(creations, 1);
        assert.equal((yield* adapter.listSessions()).length, 1);
        query.failClose = false;
        yield* adapter.stopSession(THREAD_ID);
        assert.equal(query.readerFinished, true);
        yield* adapter.startSession(input);
        assert.equal(creations, 2);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            query.failClose = false;
            query.close();
            query.releaseRetirement();
          }),
        ),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(layer),
      );
    },
  );

  it.effect(
    "bounds a pending reader retirement and retains its owner until the exact reader exits",
    () => {
      const query = new PendingReadClaudeQuery(true);
      const layer = Layer.effect(
        ClaudeAdapter,
        makeClaudeAdapter(decodeClaudeSettings({}), { createQuery: () => query }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Effect.promise(() => query.readStarted);
        const stopping = yield* Effect.exit(adapter.stopSession(THREAD_ID)).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const result = yield* Fiber.join(stopping);
        assert.equal(result._tag, "Failure");
        assert.equal(query.closeCalls, 1);
        assert.equal(query.readerFinished, false);
        assert.equal((yield* adapter.listSessions()).length, 1);
        query.releaseRetirement();
        yield* adapter.stopSession(THREAD_ID);
        assert.equal(query.readerFinished, true);
        assert.equal((yield* adapter.listSessions()).length, 0);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            query.close();
            query.releaseRetirement();
          }),
        ),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(layer),
      );
    },
  );

  it.effect("closes the previous session before replacing an existing thread session", () => {
    const queries: FakeClaudeQuery[] = [];
    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: () => {
            const query = new FakeClaudeQuery();
            queries.push(query);
            return query;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const firstSession = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const secondSession = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        resumeCursor: firstSession.resumeCursor,
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const activeSessions = yield* adapter.listSessions();

      assert.equal(queries.length, 2);
      assert.equal(queries[0]?.closeCalls, 1);
      assert.equal(queries[1]?.closeCalls, 0);
      assert.equal(yield* adapter.hasSession(THREAD_ID), true);
      assert.equal(activeSessions.length, 1);
      assert.deepEqual(activeSessions[0]?.resumeCursor, secondSession.resumeCursor);
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "session.started",
          "session.configured",
          "session.state.changed",
        ],
      );
      assert.equal(
        runtimeEvents.some((event) => event.type === "session.exited"),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect("stopSession does not throw into the SDK prompt consumer", () => {
    // The SDK consumes user messages via `for await (... of prompt)`.
    // Stopping a session must end that loop cleanly — not throw an error.
    //
    // FakeClaudeQuery.close() masks this by resolving pending iterators
    // before the shutdown propagates. Override it to match real SDK behavior
    // where close() does not resolve the prompt consumer.
    const query = new FakeClaudeQuery();
    (query as { close: () => void }).close = () => {
      query.closeCalls += 1;
    };

    let promptConsumerError: unknown = undefined;

    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: (input) => {
            // Simulate the SDK consuming the prompt iterable
            (async () => {
              try {
                for await (const _message of input.prompt) {
                  /* SDK processes user messages */
                }
              } catch (error) {
                promptConsumerError = error;
              }
            })();
            return query;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);

      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, () => Effect.void),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.stopSession(THREAD_ID);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;

      runtimeEventsFiber.interruptUnsafe();

      assert.equal(
        promptConsumerError,
        undefined,
        `Prompt consumer should not receive a thrown error on session stop, ` +
          `but got: "${promptConsumerError instanceof Error ? promptConsumerError.message : String(promptConsumerError)}"`,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect("forwards Claude task progress summaries for subagent updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const progressFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress",
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-subagent-1",
        description: "Running background teammate",
        summary: "Code reviewer checked the migration edge cases.",
        usage: {
          total_tokens: 123,
          tool_uses: 4,
          duration_ms: 987,
        },
        session_id: "sdk-session-task-summary",
        uuid: "task-progress-1",
      } as unknown as SDKMessage);
      const progressEvent = Array.from(yield* Fiber.join(progressFiber))[0];
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.equal(
          progressEvent.payload.summary,
          "Code reviewer checked the migration edge cases.",
        );
        assert.equal(progressEvent.payload.description, "Running background teammate");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps tasks closed at Claude resume outside the active turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const taskEvents = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.completed",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      const sessionId = "550e8400-e29b-41d4-a716-446655440000";
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: { threadId: RESUME_THREAD_ID, resume: sessionId, turnCount: 3 },
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({ threadId: RESUME_THREAD_ID, input: "Continue." });

      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "old-agent",
        task_type: "local_agent",
        reason: "unfinished_at_resume",
        status: "failed",
        output_file: "",
        summary: "The task had no recorded end.",
        session_id: sessionId,
        uuid: "550e8400-e29b-41d4-a716-446655440001",
      });
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "current-shell",
        status: "completed",
        duration_ms: 1_582,
        output_file: "",
        summary: "The task finished.",
        session_id: sessionId,
        uuid: "550e8400-e29b-41d4-a716-446655440002",
      });

      const [closed, completed] = Array.from(yield* Fiber.join(taskEvents));
      assert.equal(closed?.turnId, undefined);
      assert.deepEqual(closed?.payload, {
        taskId: RuntimeTaskId.make("old-agent"),
        taskType: "local_agent",
        reason: "unfinished_at_resume",
        status: "failed",
        summary: "The task had no recorded end.",
      });
      assert.equal(completed?.turnId, turn.turnId);
      assert.deepEqual(completed?.payload, {
        taskId: RuntimeTaskId.make("current-shell"),
        status: "completed",
        durationMs: 1_582,
        summary: "The task finished.",
      });
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps Claude task progress usage out of context window updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const taskEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress" || event.type === "thread.token-usage.updated",
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-usage-1",
        description: "Thinking through the patch",
        usage: {
          total_tokens: 321,
          tool_uses: 2,
          duration_ms: 654,
        },
        session_id: "sdk-session-task-usage",
        uuid: "task-usage-progress-1",
      } as unknown as SDKMessage);

      const taskEvents = Array.from(yield* Fiber.join(taskEventFiber));
      const progressEvent = taskEvents[0];
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.deepEqual(progressEvent.payload.usage, {
          total_tokens: 321,
          tool_uses: 2,
          duration_ms: 654,
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "uses Claude message usage for the live context window and result totals for throughput",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const runFork = Effect.runForkWith(context);
        const adapter = yield* ClaudeAdapter;
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const modelSelection = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "1m" }],
        );

        const runtimeEventsFiber = runFork(
          Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              runtimeEvents.push(event);
            }),
          ),
        );

        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection,
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "hello",
          modelSelection,
          attachments: [],
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        runtimeEvents.length = 0;

        harness.query.emit({
          type: "stream_event",
          event: {
            type: "message_start",
            message: {
              model: "claude-fable-5",
              id: "msg-fable-live-usage",
              type: "message",
              role: "assistant",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              stop_details: null,
              usage: {
                input_tokens: 2,
                cache_creation_input_tokens: 395_871,
                cache_read_input_tokens: 15_939,
                output_tokens: 3,
                cache_creation: {
                  ephemeral_5m_input_tokens: 0,
                  ephemeral_1h_input_tokens: 395_871,
                },
                service_tier: "standard",
              },
            },
          },
          session_id: "sdk-session-fable-live-usage",
          parent_tool_use_id: null,
          uuid: "stream-fable-live-usage",
          ttft_ms: 10,
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: "task-fable-subagent-usage",
          description: "Background subagent progress",
          usage: {
            total_tokens: 9_093,
            tool_uses: 1,
            duration_ms: 1_991,
          },
          session_id: "sdk-session-fable-live-usage",
          uuid: "task-fable-subagent-usage",
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 1234,
          duration_api_ms: 1200,
          num_turns: 2,
          result: "done",
          stop_reason: "end_turn",
          session_id: "sdk-session-fable-live-usage",
          usage: {
            input_tokens: 400,
            cache_creation_input_tokens: 788_309,
            cache_read_input_tokens: 31_878,
            output_tokens: 1_396,
          },
          modelUsage: {
            "claude-fable-5": {
              contextWindow: 1_000_000,
              maxOutputTokens: 64_000,
            },
          },
        } as unknown as SDKMessage);
        harness.query.finish();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const usageEvents = runtimeEvents.filter(
          (event) => event.type === "thread.token-usage.updated",
        );
        assert.equal(usageEvents.length, 2);

        const liveUsageEvent = usageEvents[0];
        assert.equal(liveUsageEvent?.type, "thread.token-usage.updated");
        if (liveUsageEvent?.type === "thread.token-usage.updated") {
          assert.deepEqual(liveUsageEvent.payload, {
            usage: {
              usedTokens: 411_815,
              lastUsedTokens: 411_815,
              inputTokens: 411_812,
              cachedInputTokens: 15_939,
              lastCachedInputTokens: 15_939,
              cacheWriteInputTokens: 395_871,
              lastCacheWriteInputTokens: 395_871,
              outputTokens: 3,
              maxTokens: 1_000_000,
            },
          });
        }

        const finalUsageEvent = usageEvents.at(-1);
        assert.equal(finalUsageEvent?.type, "thread.token-usage.updated");
        if (finalUsageEvent?.type === "thread.token-usage.updated") {
          assert.deepEqual(finalUsageEvent.payload, {
            usage: {
              usedTokens: 411_815,
              lastUsedTokens: 411_815,
              totalProcessedTokens: 821_983,
              inputTokens: 411_812,
              cachedInputTokens: 15_939,
              lastCachedInputTokens: 15_939,
              totalCachedInputTokens: 31_878,
              cacheWriteInputTokens: 395_871,
              lastCacheWriteInputTokens: 395_871,
              totalCacheWriteInputTokens: 788_309,
              outputTokens: 3,
              maxTokens: 1_000_000,
            },
          });
        }

        assert.equal(
          usageEvents.some(
            (event) =>
              event.type === "thread.token-usage.updated" &&
              event.payload.usage.usedTokens === 9_093,
          ),
          false,
        );

        runtimeEventsFiber.interruptUnsafe();
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("maps Claude task_updated patches without runtime warnings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "task_updated",
        task_id: "task-update-running",
        patch: {
          status: "running",
          summary: "Background agent is checking imports.",
        },
        session_id: "sdk-session-task-updated",
        uuid: "task-update-running-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      harness.query.emit({
        type: "system",
        subtype: "task_updated",
        task_id: "task-update-completed",
        patch: {
          status: "completed",
          end_time: 1_781_176_454_986,
        },
        session_id: "sdk-session-task-updated",
        uuid: "task-update-completed-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const progressEvent = runtimeEvents.find(
        (event) =>
          event.type === "task.progress" &&
          event.payload.taskId === RuntimeTaskId.make("task-update-running"),
      );
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.equal(progressEvent.payload.description, "Task running");
        assert.equal(progressEvent.payload.summary, "Background agent is checking imports.");
      }

      const completedEvent = runtimeEvents.find(
        (event) =>
          event.type === "task.completed" &&
          event.payload.taskId === RuntimeTaskId.make("task-update-completed"),
      );
      assert.equal(completedEvent?.type, "task.completed");
      if (completedEvent?.type === "task.completed") {
        assert.equal(completedEvent.payload.status, "completed");
      }

      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.warning"),
        false,
      );
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reports a requested Claude fast-mode fallback once per upstream status", () => {
    // The upstream fallback only fires when Club actually requested Fast, which
    // requires this instance to allow paid usage.
    const harness = makeHarness({ claudeConfig: { allowPaidUsage: true } });
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [{ id: "fastMode", value: true }],
        ),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      const fastModeFallback = {
        type: "system",
        subtype: "init",
        fast_mode_state: "off",
        fast_mode_disabled_reason: "sdk_opt_in_required",
        capabilities: [],
        session_id: "sdk-session-fast-mode",
        uuid: "fast-mode-fallback",
      } as unknown as SDKMessage;
      harness.query.emit(fastModeFallback);
      harness.query.emit({
        ...fastModeFallback,
        uuid: "fast-mode-fallback-duplicate",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const warnings = runtimeEvents.filter((event) => event.type === "runtime.warning");
      assert.equal(warnings.length, 1);
      const warning = warnings[0];
      assert.equal(warning?.type, "runtime.warning");
      if (warning?.type === "runtime.warning") {
        assert.equal(
          warning.payload.message,
          "Claude could not activate the requested fast mode; this session is continuing at standard speed.",
        );
        assert.deepEqual(warning.payload.detail, {
          fastModeState: "off",
          fastModeDisabledReason: "sdk_opt_in_required",
        });
      }

      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps progress heartbeats quiet and surfaces each subagent retry once", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run the delegated task",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-subagent-retry",
        uuid: "stream-subagent-retry-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-subagent-retry-thread",
          },
        },
      } as unknown as SDKMessage);
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const progressEventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "tool_progress",
        tool_use_id: "tool-heartbeat-1",
        tool_name: "Agent",
        parent_tool_use_id: null,
        elapsed_time_seconds: 30,
        heartbeat: true,
        session_id: "sdk-session-subagent-retry",
        uuid: "00000000-0000-4000-8000-000000000221",
      } satisfies SDKMessage);
      const retryMessage = {
        type: "tool_progress",
        tool_use_id: "tool-retry-1",
        tool_name: "Agent",
        parent_tool_use_id: null,
        elapsed_time_seconds: 31,
        task_id: "task-retry-1",
        subagent_type: "code-reviewer",
        subagent_retry: {
          agent_id: "agent-retry-1",
          attempt: 2,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: 529,
          error_category: "overloaded",
        },
        session_id: "sdk-session-subagent-retry",
        uuid: "00000000-0000-4000-8000-000000000222",
      } satisfies SDKMessage;
      harness.query.emit(retryMessage);
      harness.query.emit({
        ...retryMessage,
        uuid: "00000000-0000-4000-8000-000000000223",
      });

      const progressEvents = Array.from(yield* Fiber.join(progressEventsFiber));
      assert.equal(progressEvents.filter((event) => event.type === "tool.progress").length, 3);
      const retryEvents = progressEvents.filter((event) => event.type === "task.progress");
      assert.equal(retryEvents.length, 1);
      const retryEvent = retryEvents[0];
      assert.equal(retryEvent?.type, "task.progress");
      if (retryEvent?.type === "task.progress") {
        assert.equal(retryEvent.payload.taskId, RuntimeTaskId.make("task-retry-1"));
        assert.equal(
          retryEvent.payload.summary,
          "Retrying code-reviewer subagent after overloaded (retry 2/3, 500 ms delay).",
        );
        assert.equal(retryEvent.payload.lastToolName, "Agent");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("silently ignores Claude thinking token telemetry", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "thinking_tokens",
        estimated_tokens: 50,
        estimated_tokens_delta: 50,
        session_id: "sdk-session-thinking-tokens",
        uuid: "thinking-tokens-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" || event.type === "thread.token-usage.updated",
        ),
        false,
      );

      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-after-thinking-tokens",
        description: "Visible work",
        session_id: "sdk-session-thinking-tokens",
        uuid: "task-after-thinking-tokens",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.equal(
        runtimeEvents.some((event) => event.type === "task.started"),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" || event.type === "thread.token-usage.updated",
        ),
        false,
      );
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("handles current Claude SDK system messages without generic warnings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "commands_changed",
        commands: [],
        session_id: "sdk-session-191",
        uuid: "commands-changed-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "background-task-204",
            task_type: "agent",
            description: "Indexing repository context",
          },
        ],
        session_id: "sdk-session-204",
        uuid: "background-tasks-changed-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "informational",
        content: "Slash command output was rendered.",
        level: "info",
        session_id: "sdk-session-191",
        uuid: "informational-info-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "notification",
        key: "low",
        text: "Background notification",
        priority: "low",
        session_id: "sdk-session-191",
        uuid: "notification-low-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "prompt_suggestion",
        suggestion: "What should I do next?",
        session_id: "sdk-session-191",
        uuid: "prompt-suggestion-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "control_request_progress",
        summary: "Refreshing Claude workspace metadata.",
        request_id: "control-progress-198",
        session_id: "sdk-session-198",
        uuid: "control-progress-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "conversation_reset",
        reason: "remote_reset",
        session_id: "sdk-session-198",
        uuid: "conversation-reset-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "active_goal",
        id: "goal-198",
        objective: "Finish the requested implementation.",
        session_id: "sdk-session-198",
        uuid: "active-goal-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "post_turn_summary",
        status_category: "review_ready",
        status_detail: "Implemented the requested parser fix",
        needs_action: "Review the diff",
        summarizes_uuid: "assistant-198",
        session_id: "sdk-session-198",
        uuid: "post-turn-summary-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_summary",
        detail: "Explored the repository layout",
        session_id: "sdk-session-198",
        uuid: "task-summary-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "session_state_changed",
        state: "running",
        session_id: "sdk-session-191",
        uuid: "session-state-running-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "worker_shutting_down",
        reason: "host_exit",
        session_id: "sdk-session-191",
        uuid: "worker-shutting-down-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "model_refusal_fallback",
        trigger: "refusal",
        direction: "retry",
        scope: "local",
        original_model: "claude-fable-5",
        fallback_model: "claude-sonnet-4-5",
        request_id: "req-191",
        api_refusal_category: "cyber",
        api_refusal_explanation: "Refusal category explanation.",
        retracted_message_uuids: ["retracted-1"],
        content: "Claude retried the turn on a fallback model after a model refusal.",
        session_id: "sdk-session-191",
        uuid: "model-refusal-fallback-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "model_refusal_no_fallback",
        original_model: "claude-fable-5",
        request_id: "req-195",
        api_refusal_category: "cyber",
        api_refusal_explanation: "Refusal category explanation.",
        refused_user_message_uuid: "user-message-195",
        content: "Claude refused the turn and no fallback model was configured.",
        session_id: "sdk-session-195",
        uuid: "model-refusal-no-fallback-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "informational",
        content: "Continuation was blocked by a hook.",
        level: "warning",
        prevent_continuation: true,
        session_id: "sdk-session-191",
        uuid: "informational-warning-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "notification",
        key: "immediate",
        text: "Immediate provider notification",
        priority: "immediate",
        timeout_ms: 5000,
        session_id: "sdk-session-191",
        uuid: "notification-immediate-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message.startsWith("Unhandled Claude"),
        ),
        false,
      );

      const runningState = runtimeEvents.find(
        (event) =>
          event.type === "session.state.changed" &&
          event.payload.reason === "session_state_changed:running",
      );
      assert.equal(runningState?.type, "session.state.changed");
      if (runningState?.type === "session.state.changed") {
        assert.equal(runningState.payload.state, "running");
      }

      const workerState = runtimeEvents.find(
        (event) =>
          event.type === "session.state.changed" &&
          event.payload.reason === "worker_shutting_down:host_exit",
      );
      assert.equal(workerState?.type, "session.state.changed");
      if (workerState?.type === "session.state.changed") {
        assert.equal(workerState.payload.state, "waiting");
      }

      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "tool.progress" &&
            event.payload.summary === "Implemented the requested parser fix — Review the diff",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "tool.progress" &&
            event.payload.summary === "Explored the repository layout",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "tool.progress" &&
            event.payload.summary === "Refreshing Claude workspace metadata.",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "task.progress" &&
            event.payload.taskId === RuntimeTaskId.make("goal-198"),
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "task.progress" &&
            event.payload.taskId === RuntimeTaskId.make("background-task-204") &&
            event.payload.description === "Indexing repository context",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) => event.type === "thread.state.changed" && event.payload.state === "active",
        ),
        true,
      );

      const refusalFallbackWarning = runtimeEvents.find(
        (event) =>
          event.type === "runtime.warning" && event.payload.message.includes("fallback model"),
      );
      assert.equal(refusalFallbackWarning?.type, "runtime.warning");
      if (refusalFallbackWarning?.type === "runtime.warning") {
        assert.equal(
          (refusalFallbackWarning.payload.detail as { readonly scope?: unknown }).scope,
          "local",
        );
      }
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message ===
              "Claude refused the turn and no fallback model was configured.",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message === "Continuation was blocked by a hook.",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message === "Immediate provider notification",
        ),
        true,
      );

      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits Claude context window on result completion usage snapshots", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage",
        usage: {
          input_tokens: 4,
          cache_creation_input_tokens: 2715,
          cache_read_input_tokens: 21144,
          output_tokens: 679,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 24542,
            lastUsedTokens: 24542,
            inputTokens: 23863,
            cachedInputTokens: 21144,
            lastCachedInputTokens: 21144,
            totalCachedInputTokens: 21144,
            cacheWriteInputTokens: 2715,
            lastCacheWriteInputTokens: 2715,
            totalCacheWriteInputTokens: 2715,
            outputTokens: 679,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "emits deduplicated billing snapshots independently of context and starts a new accounting scope on reset",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "thread.usage-accounting.updated"),
          Stream.take(5),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        const emitAssistant = (id: string, input: number) =>
          harness.query.emit({
            type: "assistant",
            uuid: `sdk-${id}`,
            parent_tool_use_id: null,
            session_id: "sdk-billing-session",
            message: {
              id,
              model: "claude-sonnet-5",
              role: "assistant",
              content: [],
              usage: {
                input_tokens: input,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 0,
              },
            },
          } as unknown as SDKMessage);
        const emitResult = (input: number, output: number, sessionId = "sdk-billing-session") =>
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: false,
            uuid: `result-${input}`,
            session_id: sessionId,
            result: "done",
            stop_reason: "end_turn",
            num_turns: 1,
            duration_ms: 1,
            duration_api_ms: 1,
            usage: {
              input_tokens: input,
              output_tokens: output,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage: {
              "claude-sonnet-5": {
                inputTokens: input,
                outputTokens: output,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
              },
            },
          } as unknown as SDKMessage);
        emitAssistant("api-a", 100000);
        emitAssistant("api-a", 100000);
        emitAssistant("api-b", 101000);
        emitResult(201000, 100);
        const newSessionId = "30000000-0000-4000-8000-000000000000";
        const reset = {
          type: "conversation_reset",
          new_conversation_id: newSessionId,
          session_id: "sdk-billing-session",
          uuid: "40000000-0000-4000-8000-000000000000",
        } as SDKMessage;
        harness.query.emit(reset);
        emitResult(201000, 100);
        emitResult(300000, 200, newSessionId);
        harness.query.emit(reset);
        emitResult(400000, 300, newSessionId);

        const events = yield* Fiber.join(observed);
        const snapshots = events.map((event) => event.payload);
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.inputTokens),
          [100000, 201000, 201000, 300000, 400000],
        );
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.outputTokens),
          [0, 0, 100, 200, 300],
        );
        assert.equal(snapshots[0]?.scopeId, snapshots[2]?.scopeId);
        assert.notEqual(snapshots[0]?.scopeId, snapshots[3]?.scopeId);
        assert.equal(snapshots[3]?.revision, 1);
        assert.equal(snapshots[4]?.scopeId, snapshots[3]?.scopeId);
        assert.equal(snapshots[4]?.revision, 2);
        assert.isTrue(snapshots.every((snapshot) => snapshot.role === "primary"));
        assert.equal(JSON.stringify(snapshots).includes("sdk-billing-session"), false);
        assert.equal(JSON.stringify(snapshots).includes("api-a"), false);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  for (const cliVersion of ["2.1.278", "2.1.274"]) {
    it.effect(`separates resumed Claude usage from saved history on CLI ${cliVersion}`, () => {
      const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-accounting-resume-"));
      const cwd = path.join(homePath, "workspace");
      const sessionId = "550e8400-e29b-41d4-a716-446655440000";
      const project = claudeProjectDirectoryForTest(homePath, cwd);
      mkdirSync(project, { recursive: true });
      const model = "claude-sonnet-5";
      const totals = (inputTokens: number, outputTokens: number) => ({
        [model]: {
          inputTokens,
          outputTokens,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      });
      writeFileSync(
        path.join(project, `${sessionId}.jsonl`),
        JSON.stringify({
          type: "cost-state",
          sessionId,
          modelUsage: totals(1000, 100),
        }) + "\n",
        { mode: 0o600 },
      );
      const harness = makeHarness({
        cwd,
        claudeConfig: { homePath },
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        const observed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "thread.usage-accounting.updated"),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
          cwd,
          resumeCursor: { resume: sessionId, turnCount: 1 },
        });
        assert.equal(harness.getLastCreateQueryInput()?.options.resume, sessionId);
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "new input", attachments: [] });
        harness.query.emit({
          type: "system",
          subtype: "init",
          claude_code_version: cliVersion,
          session_id: sessionId,
          uuid: "init-usage",
          capabilities: [],
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "assistant",
          uuid: "new-assistant",
          session_id: sessionId,
          parent_tool_use_id: null,
          message: {
            id: "new-api-request",
            model: "claude-sonnet-5",
            content: [],
            usage: {
              input_tokens: 100,
              output_tokens: 999,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        } as unknown as SDKMessage);
        const emitResult = (modelUsage: ReturnType<typeof totals>, nativeSessionId = sessionId) =>
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: false,
            uuid: "new-result",
            session_id: nativeSessionId,
            result: "done",
            stop_reason: "end_turn",
            num_turns: 1,
            duration_ms: 1,
            duration_api_ms: 1,
            usage: {
              input_tokens: 200,
              output_tokens: 20,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage,
          } as unknown as SDKMessage);
        emitResult(cliVersion === "2.1.278" ? totals(1200, 120) : totals(200, 20));
        harness.query.emit({
          type: "conversation_reset",
          new_conversation_id: "30000000-0000-4000-8000-000000000000",
          session_id: sessionId,
          uuid: "40000000-0000-4000-8000-000000000000",
        } as SDKMessage);
        emitResult(totals(300, 30), "30000000-0000-4000-8000-000000000000");
        const snapshots = (yield* Fiber.join(observed)).map((event) => event.payload);
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.inputTokens),
          [100, 200, 300],
        );
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.outputTokens),
          [0, 20, 30],
        );
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.completeness),
          ["input-only", "complete", "complete"],
        );
        assert.equal(snapshots[0]?.scopeId, snapshots[1]?.scopeId);
        assert.notEqual(snapshots[1]?.scopeId, snapshots[2]?.scopeId);
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("attaches one measured decode interval per primary Claude message", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const sessionId = "sdk-session-generation";
      const frame = (uuid: string, event: unknown, parentToolUseId: string | null = null) =>
        ({
          type: "stream_event",
          session_id: sessionId,
          uuid,
          parent_tool_use_id: parentToolUseId,
          event,
        }) as unknown as SDKMessage;
      const adapter = yield* ClaudeAdapter;
      const samples: unknown[] = [];
      const firstDelta = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "content.delta") yield* Deferred.succeed(firstDelta, undefined);
          if (event.type === "thread.token-usage.updated") {
            samples.push(event.payload.usage.responseGeneration);
          }
          if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
        }),
      ).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "time this reply",
        attachments: [],
      });
      harness.query.emit(
        frame("generation-start", {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 1 } },
        }),
      );
      harness.query.emit(
        frame("generation-block", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
      );
      harness.query.emit(
        frame("generation-delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello" },
        }),
      );
      // Observe the first output at t=0, then let two seconds of decoding pass.
      yield* Deferred.await(firstDelta);
      yield* TestClock.adjust(2_000);
      harness.query.emit(
        frame(
          "generation-child",
          { type: "message_delta", usage: { output_tokens: 300 } },
          "nested-tool",
        ),
      );
      harness.query.emit(frame("generation-stop", { type: "content_block_stop", index: 0 }));
      harness.query.emit(
        frame("generation-usage", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 160 },
        }),
      );
      // The result spreads the remembered message snapshot into its own usage;
      // it must not repeat the sample and double-count this response.
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 2_100,
        duration_api_ms: 2_050,
        num_turns: 1,
        result: "Hello",
        stop_reason: "end_turn",
        session_id: sessionId,
        usage: { input_tokens: 10, output_tokens: 160 },
      } as unknown as SDKMessage);
      yield* Deferred.await(completed);

      assert.deepEqual(
        samples.filter((sample) => sample !== undefined),
        [{ outputTokens: 160, durationMs: 2_000 }],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("clamps oversized Claude usage to the reported context window", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage-clamped",
        usage: {
          total_tokens: 535000,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 200000,
            lastUsedTokens: 200000,
            totalProcessedTokens: 535000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses the selected Claude context window over conflicting model usage metadata", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const modelSelection = createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-7",
        [{ id: "contextWindow", value: "200k" }],
      );

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection,
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        modelSelection,
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage-selected-window",
        usage: {
          total_tokens: 250000,
        },
        modelUsage: {
          "claude-opus-4-7[1m]": {
            contextWindow: 1000000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 200000,
            lastUsedTokens: 200000,
            totalProcessedTokens: 250000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not let Claude task progress snapshots override result context totals", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "thread.token-usage.updated" || event.type === "turn.completed",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-usage-clamped",
        description: "Thinking through the patch",
        usage: {
          total_tokens: 190000,
        },
        session_id: "sdk-session-task-usage-clamped",
        uuid: "task-usage-progress-clamped",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage-clamped-after-progress",
        usage: {
          total_tokens: 535000,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));

      const usageEvents = runtimeEvents.filter(
        (event) => event.type === "thread.token-usage.updated",
      );
      assert.equal(usageEvents.length, 1);
      const finalUsageEvent = usageEvents.at(-1);
      assert.equal(finalUsageEvent?.type, "thread.token-usage.updated");
      if (finalUsageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(finalUsageEvent.payload, {
          usage: {
            usedTokens: 200000,
            lastUsedTokens: 200000,
            totalProcessedTokens: 535000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "emits completion only after turn result when assistant frames arrive before deltas",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        harness.query.emit({
          type: "assistant",
          session_id: "sdk-session-early-assistant",
          uuid: "assistant-early",
          parent_tool_use_id: null,
          message: {
            id: "assistant-message-early",
            content: [
              { type: "tool_use", id: "tool-early", name: "Read", input: { path: "a.ts" } },
            ],
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-early-assistant",
          uuid: "stream-early",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: "Late text",
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-early-assistant",
          uuid: "result-early",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.deepEqual(
          runtimeEvents.map((event) => event.type),
          [
            "session.started",
            "session.configured",
            "session.state.changed",
            "turn.started",
            "thread.started",
            "content.delta",
            "item.completed",
            "turn.completed",
          ],
        );

        const deltaIndex = runtimeEvents.findIndex((event) => event.type === "content.delta");
        const completedIndex = runtimeEvents.findIndex((event) => event.type === "item.completed");
        assert.equal(deltaIndex >= 0 && completedIndex >= 0 && deltaIndex < completedIndex, true);

        const deltaEvent = runtimeEvents[deltaIndex];
        assert.equal(deltaEvent?.type, "content.delta");
        if (deltaEvent?.type === "content.delta") {
          assert.equal(deltaEvent.payload.delta, "Late text");
          assert.equal(String(deltaEvent.turnId), String(turn.turnId));
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("creates a fresh assistant message when Claude reuses a text block index", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 9).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Second",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-reused-text-index",
        uuid: "result-reused-text-index",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "content.delta",
          "item.completed",
        ],
      );

      const assistantDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantDeltas.length, 2);
      if (assistantDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantDeltas;
      assert.equal(firstAssistantDelta?.type, "content.delta");
      assert.equal(secondAssistantDelta?.type, "content.delta");
      if (
        firstAssistantDelta?.type !== "content.delta" ||
        secondAssistantDelta?.type !== "content.delta"
      ) {
        return;
      }
      assert.equal(firstAssistantDelta.payload.delta, "First");
      assert.equal(secondAssistantDelta.payload.delta, "Second");
      assert.notEqual(firstAssistantDelta.itemId, secondAssistantDelta.itemId);

      const assistantCompletions = runtimeEvents.filter(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      assert.equal(assistantCompletions.length, 2);
      assert.equal(String(assistantCompletions[0]?.itemId), String(firstAssistantDelta.itemId));
      assert.equal(String(assistantCompletions[1]?.itemId), String(secondAssistantDelta.itemId));
      assert.notEqual(
        String(assistantCompletions[0]?.itemId),
        String(assistantCompletions[1]?.itemId),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("falls back to assistant payload text when stream deltas are absent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-fallback-text",
        uuid: "assistant-fallback",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-fallback",
          content: [{ type: "text", text: "Fallback hello" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-fallback-text",
        uuid: "result-fallback",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Fallback hello");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("segments Claude assistant text blocks around tool calls", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 13).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-interleaved-1",
            name: "Grep",
            input: {
              pattern: "assistant",
              path: "src",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-interleaved",
        uuid: "user-tool-result-interleaved",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-interleaved-1",
              content: "src/example.ts:1:assistant",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 2,
          delta: {
            type: "text_delta",
            text: "Second message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 2,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-interleaved",
        uuid: "result-interleaved",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.updated",
          "item.completed",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const assistantTextDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantTextDeltas.length, 2);
      if (assistantTextDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantTextDeltas;
      if (!firstAssistantDelta || !secondAssistantDelta) {
        return;
      }
      assert.notEqual(String(firstAssistantDelta.itemId), String(secondAssistantDelta.itemId));

      const firstAssistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "assistant_message" &&
          String(event.itemId) === String(firstAssistantDelta.itemId),
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      const secondAssistantDeltaIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "content.delta" &&
          event.payload.streamKind === "assistant_text" &&
          String(event.itemId) === String(secondAssistantDelta.itemId),
      );

      assert.equal(
        firstAssistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          secondAssistantDeltaIndex >= 0 &&
          firstAssistantCompletedIndex < toolStartedIndex &&
          toolStartedIndex < secondAssistantDeltaIndex,
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not fabricate provider thread ids before first SDK session_id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      assert.equal(session.threadId, THREAD_ID);

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(turn.threadId, THREAD_ID);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-thread-real",
        uuid: "stream-thread-real",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-thread-real",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-thread-real",
        uuid: "result-thread-real",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
        ],
      );

      const sessionStarted = runtimeEvents[0];
      assert.equal(sessionStarted?.type, "session.started");
      if (sessionStarted?.type === "session.started") {
        assert.equal(sessionStarted.threadId, THREAD_ID);
      }

      const threadStarted = runtimeEvents[4];
      assert.equal(threadStarted?.type, "thread.started");
      if (threadStarted?.type === "thread.started") {
        assert.equal(threadStarted.threadId, THREAD_ID);
        assert.deepEqual(threadStarted.payload, {
          providerThreadId: "sdk-thread-real",
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("bridges approval request/response lifecycle through canUseTool", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "approve this",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-approval-1",
        uuid: "stream-approval-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-approval-thread",
          },
        },
      } as unknown as SDKMessage);

      const threadStarted = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(threadStarted._tag, "Some");
      if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
        return;
      }

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "Bash",
        { command: "pwd" },
        {
          signal: new AbortController().signal,
          suggestions: [
            {
              type: "addRules",
              behavior: "allow",
              destination: "session",
              rules: [{ toolName: "Bash", ruleContent: "pwd" }],
            },
          ],
          toolUseID: "tool-use-1",
          requestId: "permission-request-1",
        },
      );

      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some") {
        return;
      }
      assert.equal(requested.value.type, "request.opened");
      if (requested.value.type !== "request.opened") {
        return;
      }
      assert.isTrue(requested.value.payload.supportsSessionApproval);
      assert.deepEqual(requested.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-use-1"),
      });
      const runtimeRequestId = requested.value.requestId;
      assert.equal(typeof runtimeRequestId, "string");
      if (runtimeRequestId === undefined) {
        return;
      }

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(runtimeRequestId),
        "accept",
      );

      const resolved = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.requestId, requested.value.requestId);
      assert.equal(resolved.value.payload.decision, "accept");
      assert.deepEqual(resolved.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-use-1"),
      });

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permissionResult, { behavior: "allow", updatedInput: { command: "pwd" } });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  const sessionRule = {
    type: "addRules",
    behavior: "allow",
    destination: "session",
    rules: [{ toolName: "Bash", ruleContent: "pwd" }],
  } satisfies PermissionUpdate;

  for (const testCase of [
    { label: "a scoped session rule", suggestions: [sessionRule], allowed: true },
    { label: "missing suggestions" },
    { label: "empty suggestions", suggestions: [] },
    { label: "SDK suppression", suggestions: [sessionRule], suppress: true },
    { label: "an explicit ask rule", suggestions: [sessionRule], matchedAskRule: true },
    { label: "an unchecked Auto request", suggestions: [sessionRule], autoModeUnchecked: true },
    { label: "managed-only permission rules", suggestions: [sessionRule], managedRulesOnly: true },
    {
      label: "a scoped local rule limited to the session",
      suggestions: [{ ...sessionRule, destination: "localSettings" }],
      allowed: true,
    },
    {
      label: "a durable project rule",
      suggestions: [{ ...sessionRule, destination: "projectSettings" }],
    },
    {
      label: "a mixed destination batch",
      suggestions: [sessionRule, { ...sessionRule, destination: "userSettings" }],
    },
    {
      label: "a mode change",
      suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }],
    },
    {
      label: "a whole-tool rule",
      suggestions: [{ ...sessionRule, rules: [{ toolName: "Bash" }] }],
    },
    {
      label: "a universal wildcard rule",
      suggestions: [{ ...sessionRule, rules: [{ toolName: "Bash", ruleContent: "*" }] }],
    },
    {
      label: "a rule for a different tool",
      suggestions: [{ ...sessionRule, rules: [{ toolName: "Write", ruleContent: "note.md" }] }],
    },
  ] satisfies ReadonlyArray<{
    label: string;
    suggestions?: PermissionUpdate[];
    allowed?: boolean;
    suppress?: boolean;
    matchedAskRule?: boolean;
    autoModeUnchecked?: boolean;
    managedRulesOnly?: boolean;
  }>) {
    it.effect(`validates session approval for ${testCase.label}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "approval-required",
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

        const input = { command: "pwd" };
        const permissionPromise = harness.getLastCreateQueryInput()!.options.canUseTool!(
          "Bash",
          input,
          {
            signal: new AbortController().signal,
            ...(testCase.suggestions ? { suggestions: testCase.suggestions } : {}),
            ...(testCase.suppress ? { suppressAlwaysAllowRule: true } : {}),
            ...(testCase.autoModeUnchecked ? { autoModeUnchecked: true as const } : {}),
            ...(testCase.managedRulesOnly ? { managedRulesOnly: true } : {}),
            ...(testCase.matchedAskRule
              ? { matchedAskRule: { toolName: "Bash", source: "projectSettings" } }
              : {}),
            toolUseID: "tool-session-permission",
            requestId: "native-session-permission",
          },
        );

        const requested = yield* Stream.runHead(adapter.streamEvents);
        if (requested._tag !== "Some" || requested.value.type !== "request.opened") {
          assert.fail("Expected a human approval request");
        }
        assert.isDefined(requested.value.requestId);
        const requestId = ApprovalRequestId.make(requested.value.requestId!);
        assert.equal(requested.value.payload.supportsSessionApproval, testCase.allowed === true);
        assert.notProperty(requested.value.payload.args, "suggestions");
        assert.notProperty(requested.value.raw?.payload, "suggestions");

        if (!testCase.allowed) {
          const failure = yield* Effect.flip(
            adapter.respondToRequest(session.threadId, requestId, "acceptForSession"),
          );
          assert.include(failure.message, "Session approval is unavailable for this request.");
        }

        const decision = testCase.allowed ? "acceptForSession" : "accept";
        yield* adapter.respondToRequest(session.threadId, requestId, decision);
        const resolved = yield* Stream.runHead(adapter.streamEvents);
        if (resolved._tag !== "Some" || resolved.value.type !== "request.resolved") {
          assert.fail("Expected the user decision");
        }
        assert.equal(resolved.value.requestId, requested.value.requestId);
        assert.equal(resolved.value.payload.decision, decision);
        assert.deepEqual(yield* Effect.promise(() => permissionPromise), {
          behavior: "allow",
          updatedInput: input,
          ...(testCase.allowed ? { updatedPermissions: [sessionRule] } : {}),
        });
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("honors rule-forced Claude approvals even in full-access mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "Bash",
        { command: "pwd" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-rule-forced-1",
          requestId: "permission-rule-forced-1",
          matchedAskRule: {
            source: "projectSettings",
            toolName: "Bash",
            ruleContent: "Bash(pwd) private-policy-fragment",
          },
        },
      );

      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some" || requested.value.type !== "request.opened") {
        return;
      }
      assert.equal(
        requested.value.payload.detail,
        "Permission rule requires confirmation. Bash: pwd",
      );
      assert.deepEqual(requested.value.payload.args, {
        toolName: "Bash",
        input: { command: "pwd" },
        toolUseId: "tool-rule-forced-1",
        matchedAskRule: true,
      });
      assert.deepEqual(requested.value.raw?.payload, {
        toolName: "Bash",
        input: { command: "pwd" },
        matchedAskRule: true,
      });

      const runtimeRequestId = requested.value.requestId;
      assert.equal(typeof runtimeRequestId, "string");
      if (runtimeRequestId === undefined) {
        return;
      }
      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(runtimeRequestId),
        "accept",
      );
      const resolved = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolved._tag, "Some");
      assert.equal(resolved._tag === "Some" ? resolved.value.type : undefined, "request.resolved");

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const decision of ["accept", "decline", "cancel"] as const) {
    it.effect(`honors a required human callback in Bypass mode: ${decision}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        const options = harness.getLastCreateQueryInput()!.options;
        assert.equal(options.permissionMode, "bypassPermissions");
        const controller = new AbortController();
        const permissionPromise = options.canUseTool!(
          "Bash",
          { command: "deploy-production" },
          {
            signal: controller.signal,
            toolUseID: "person-required-tool",
            requestId: "person-required-request",
            // A mod's person-only ask does not carry matchedAskRule.
            decisionReason: "A person must approve this action.",
          },
        );
        const requested = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(requested._tag, "Some");
        if (requested._tag !== "Some" || requested.value.type !== "request.opened") {
          assert.fail("Expected a human approval request");
        }
        yield* adapter.respondToRequest(
          session.threadId,
          ApprovalRequestId.make(requested.value.requestId!),
          decision,
        );
        const result = yield* Effect.promise(() => permissionPromise);
        assert.equal(result?.behavior, decision === "accept" ? "allow" : "deny");
        assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  for (const abortBeforeCallback of [true, false]) {
    it.effect(
      `cancels required Bypass approvals with ${abortBeforeCallback ? "an already aborted signal" : "an abort while waiting"}`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
          const controller = new AbortController();
          if (abortBeforeCallback) controller.abort();
          const permissionPromise = harness.getLastCreateQueryInput()!.options.canUseTool!(
            "Bash",
            { command: "deploy-production" },
            {
              signal: controller.signal,
              toolUseID: "cancelled-tool",
              requestId: "cancelled-request",
            },
          );
          if (!abortBeforeCallback) {
            const requested = yield* Stream.runHead(adapter.streamEvents);
            assert.equal(
              requested._tag === "Some" ? requested.value.type : undefined,
              "request.opened",
            );
            controller.abort();
            const resolved = yield* Stream.runHead(adapter.streamEvents);
            assert.equal(
              resolved._tag === "Some" ? resolved.value.type : undefined,
              "request.resolved",
            );
          }
          const result = yield* Effect.promise(() => permissionPromise);
          assert.deepEqual(result, { behavior: "deny", message: "User cancelled tool execution." });
          assert.equal(getEventListeners(controller.signal, "abort").length, 0);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );
  }

  it.effect("surfaces an Auto-mode fallback prompt instead of bypassing the classifier", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "auto",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "Bash",
        { command: "deploy-production" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-auto-fallback-1",
          requestId: "permission-auto-fallback-1",
        },
      );
      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some" || requested.value.type !== "request.opened") {
        return;
      }

      const runtimeRequestId = requested.value.requestId;
      assert.equal(typeof runtimeRequestId, "string");
      if (runtimeRequestId === undefined) {
        return;
      }
      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(runtimeRequestId),
        "decline",
      );
      yield* Stream.runHead(adapter.streamEvents);

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "deny");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies Agent tools and read-only Claude tools correctly for approvals", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const agentPermissionPromise = canUseTool(
        "Agent",
        {},
        {
          signal: new AbortController().signal,
          toolUseID: "tool-agent-1",
          requestId: "permission-request-agent-1",
        },
      );

      const agentRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(agentRequested._tag, "Some");
      if (agentRequested._tag !== "Some" || agentRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(agentRequested.value.payload.requestType, "dynamic_tool_call");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(String(agentRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => agentPermissionPromise);

      const grepPermissionPromise = canUseTool(
        "Grep",
        { pattern: "foo", path: "src" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-grep-approval-1",
          requestId: "permission-request-grep-1",
        },
      );

      const grepRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(grepRequested._tag, "Some");
      if (grepRequested._tag !== "Some" || grepRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(grepRequested.value.payload.requestType, "file_read_approval");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(String(grepRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => grepPermissionPromise);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("passes Claude resume ids without SDK checkpoint options for normal follow-ups", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: "resume-thread-1",
          resume: "550e8400-e29b-41d4-a716-446655440000",
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, RESUME_THREAD_ID);
      assert.deepEqual(session.resumeCursor, {
        threadId: RESUME_THREAD_ID,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        turnCount: 3,
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, "550e8400-e29b-41d4-a716-446655440000");
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("drops a durable Claude resume cursor when the cwd transcript is missing", () => {
    const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-missing-resume-home-"));
    const cwd = path.join(homePath, "workspace");
    const harness = makeHarness({
      cwd,
      claudeConfig: { homePath },
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          rmSync(homePath, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;
      const missingSessionId = "550e8400-e29b-41d4-a716-446655440000";

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        cwd,
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: missingSessionId,
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(session.resumeCursor, undefined);
      assert.equal(createInput?.options.resume, undefined);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "repairs a corrupted Claude resume session id from the stored assistant checkpoint",
    () => {
      const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-repair-resume-home-"));
      const cwd = path.join(homePath, "workspace");
      const staleSessionId = "550e8400-e29b-41d4-a716-446655440000";
      const repairedSessionId = "550e8400-e29b-41d4-a716-446655440001";
      const assistantUuid = "assistant-99";
      const projectDirectory = claudeProjectDirectoryForTest(homePath, cwd);
      mkdirSync(projectDirectory, { recursive: true });
      writeFileSync(
        path.join(projectDirectory, `${repairedSessionId}.jsonl`),
        `${JSON.stringify({
          type: "assistant",
          uuid: assistantUuid,
          session_id: repairedSessionId,
        })}\n`,
      );

      const harness = makeHarness({
        cwd,
        claudeConfig: { homePath },
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() =>
            rmSync(homePath, {
              recursive: true,
              force: true,
            }),
          ),
        );

        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          cwd,
          resumeCursor: {
            threadId: RESUME_THREAD_ID,
            resume: staleSessionId,
            resumeSessionAt: assistantUuid,
            turnCount: 3,
          },
          runtimeMode: "full-access",
        });

        const createInput = harness.getLastCreateQueryInput();
        assert.deepEqual(session.resumeCursor, {
          threadId: RESUME_THREAD_ID,
          resume: repairedSessionId,
          turnCount: 3,
        });
        assert.equal(createInput?.options.resume, repairedSessionId);
        assert.equal(createInput?.options.resumeSessionAt, undefined);
        assert.equal(createInput?.options.sessionId, undefined);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("passes a durable Claude resume cursor when the cwd transcript exists", () => {
    const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-present-resume-home-"));
    const cwd = path.join(homePath, "workspace");
    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    const projectDirectory = claudeProjectDirectoryForTest(homePath, cwd);
    mkdirSync(projectDirectory, { recursive: true });
    writeFileSync(path.join(projectDirectory, `${sessionId}.jsonl`), "{}\n");

    const harness = makeHarness({
      cwd,
      claudeConfig: { homePath },
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          rmSync(homePath, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        cwd,
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: sessionId,
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(session.resumeCursor, {
        threadId: RESUME_THREAD_ID,
        resume: sessionId,
        turnCount: 3,
      });
      assert.equal(createInput?.options.resume, sessionId);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reports lost session writes without exposing transcript identifiers", () => {
    const nativeEvents: unknown[] = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://writes-lost",
        write: (event) => {
          nativeEvents.push(event);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const warningFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "runtime.warning" &&
          event.payload.message.includes("could not save session data"),
      ).pipe(Stream.runHead, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "session_writes_lost",
        error_code: "ENOSPC",
        lost: ["transcript"],
        transcript_session_ids: ["private-transcript-id"],
        uuid: "00000000-0000-0000-0000-000000000001",
        session_id: "private-session-id",
      });
      const warning = yield* Fiber.join(warningFiber);
      assert.equal(warning._tag, "Some");
      if (warning._tag !== "Some" || warning.value.type !== "runtime.warning") return;
      assert.equal(JSON.stringify(warning.value).includes("private-transcript-id"), false);
      assert.equal(nativeEvents.length, 1);
      assert.equal(JSON.stringify(nativeEvents).includes("private-transcript-id"), false);
      assert.deepEqual(warning.value.payload.detail, { subtype: "session_writes_lost" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits Claude process stderr diagnostics as runtime warnings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const warningFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "runtime.warning" && event.raw?.method === "process/stderr",
      ).pipe(Stream.runHead, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const stderr = harness.getLastCreateQueryInput()?.options.stderr;
      assert.equal(typeof stderr, "function");
      if (typeof stderr !== "function") {
        return;
      }
      stderr("[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use\n");
      yield* Effect.yieldNow;
      stderr("\u001B[31mWARN slow stream path\u001B[0m\n");

      const warning = yield* Fiber.join(warningFiber);
      assert.equal(warning._tag, "Some");
      if (warning._tag !== "Some" || warning.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(warning.value.payload.message, "Claude process stderr.");
      assert.equal(warning.value.raw?.source, "claude.sdk.message");
      assert.equal(warning.value.raw?.method, "process/stderr");
      const detail = warning.value.payload.detail as { readonly line?: string } | undefined;
      assert.equal(detail?.line, "WARN slow stream path");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits Claude turn-start diagnostics when the SDK stream stays silent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const warningFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "runtime.warning" &&
          event.raw?.method === "claude.turnStart/noSdkMessageYet",
      ).pipe(Stream.runHead, Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      yield* Effect.yieldNow;
      yield* TestClock.adjust("2 seconds");
      yield* Effect.yieldNow;

      const warning = yield* Fiber.join(warningFiber);
      assert.equal(warning._tag, "Some");
      if (warning._tag !== "Some" || warning.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(warning.value.raw?.source, "claude.sdk.message");
      assert.equal(warning.value.raw?.method, "claude.turnStart/noSdkMessageYet");
      const detail = warning.value.payload.detail as
        | {
            readonly sdkMessageCount?: number;
            readonly promptTextBytes?: number;
            readonly promptAttachmentCount?: number;
          }
        | undefined;
      assert.equal(detail?.sdkMessageCount, 0);
      assert.equal(detail?.promptTextBytes, 5);
      assert.equal(detail?.promptAttachmentCount, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves durable resume ids across Claude resume hooks", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const durableSessionId = "550e8400-e29b-41d4-a716-446655440000";
      const transientHookSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: durableSessionId,
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "hook_started",
        hook_id: "resume-hook-1",
        hook_name: "SessionStart:resume",
        hook_event: "SessionStart",
        session_id: transientHookSessionId,
        uuid: "resume-hook-started",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "system",
        subtype: "hook_response",
        hook_id: "resume-hook-1",
        hook_name: "SessionStart:resume",
        hook_event: "SessionStart",
        output: "",
        stdout: "",
        stderr: "",
        outcome: "success",
        session_id: transientHookSessionId,
        uuid: "resume-hook-response",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "system",
        subtype: "init",
        apiKeySource: "none",
        claude_code_version: "test",
        cwd: "/tmp/claude-adapter-test",
        tools: [],
        mcp_servers: [],
        model: "claude-sonnet-4-5",
        permissionMode: "bypassPermissions",
        slash_commands: [],
        output_style: "default",
        skills: [],
        plugins: [],
        session_id: durableSessionId,
        uuid: "resume-init",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const threadStartedEvents = runtimeEvents.filter((event) => event.type === "thread.started");
      assert.equal(threadStartedEvents.length, 1);
      const threadStarted = threadStartedEvents[0];
      assert.equal(threadStarted?.type, "thread.started");
      if (threadStarted?.type === "thread.started") {
        assert.deepEqual(threadStarted.payload, {
          providerThreadId: durableSessionId,
        });
      }

      const activeSessions = yield* adapter.listSessions();
      const resumeCursor = activeSessions[0]?.resumeCursor as
        | {
            readonly resume?: string;
          }
        | undefined;
      assert.equal(resumeCursor?.resume, durableSessionId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not replace a durable Claude resume id with a zero-turn failed session", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const durableSessionId = "550e8400-e29b-41d4-a716-446655440000";
      const failedSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: durableSessionId,
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const completedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["No message found with message.uuid of: assistant-99"],
        session_id: failedSessionId,
        uuid: "failed-result",
        num_turns: 0,
      } as unknown as SDKMessage);

      const completed = yield* Fiber.join(completedFiber);
      assert.equal(completed._tag, "Some");
      if (completed._tag !== "Some" || completed.value.type !== "turn.completed") {
        return;
      }
      const payload = completed.value.payload as {
        readonly resumeCursor?: {
          readonly resume?: string;
          readonly turnCount?: number;
        };
      };
      assert.equal(payload.resumeCursor?.resume, durableSessionId);
      assert.equal(payload.resumeCursor?.turnCount, 3);

      const activeSessions = yield* adapter.listSessions();
      const resumeCursor = activeSessions[0]?.resumeCursor as
        | {
            readonly resume?: string;
            readonly turnCount?: number;
          }
        | undefined;
      assert.equal(resumeCursor?.resume, durableSessionId);
      assert.equal(resumeCursor?.turnCount, 3);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("lets Claude allocate fresh session ids without persisting a zero-turn cursor", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(session.resumeCursor, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.resume, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores stale zero-turn Claude resume cursors on startup", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: "550e8400-e29b-41d4-a716-446655440000",
          turnCount: 0,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(session.resumeCursor, undefined);
      assert.equal(createInput?.options.resume, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits a durable Claude resume cursor after the first completed turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const completedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);
      assert.equal(harness.getLastCreateQueryInput()?.options.sessionId, undefined);
      const sessionId = "550e8400-e29b-41d4-a716-446655440001";

      harness.query.emit({
        type: "assistant",
        session_id: sessionId,
        uuid: "assistant-first-turn",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-first-turn",
          content: [{ type: "text", text: "Hi" }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: sessionId,
        uuid: "result-first-turn",
      } as unknown as SDKMessage);

      const completed = yield* Fiber.join(completedFiber);
      assert.equal(completed._tag, "Some");
      if (completed._tag !== "Some" || completed.value.type !== "turn.completed") {
        return;
      }
      const payload = completed.value.payload as {
        readonly resumeCursor?: {
          readonly threadId?: string;
          readonly resume?: string;
          readonly resumeSessionAt?: string;
          readonly turnCount?: number;
        };
      };
      assert.equal(payload.resumeCursor?.threadId, THREAD_ID);
      assert.equal(payload.resumeCursor?.resume, sessionId);
      assert.equal(payload.resumeCursor?.resumeSessionAt, undefined);
      assert.equal(payload.resumeCursor?.turnCount, 1);

      const activeSessions = yield* adapter.listSessions();
      assert.deepEqual(activeSessions[0]?.resumeCursor, payload.resumeCursor);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "supports rollbackThread by trimming in-memory turns and preserving earlier turns",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "first",
          attachments: [],
        });

        const firstCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-rollback",
          uuid: "result-first",
        } as unknown as SDKMessage);

        const firstCompleted = yield* Fiber.join(firstCompletedFiber);
        assert.equal(firstCompleted._tag, "Some");
        if (firstCompleted._tag === "Some" && firstCompleted.value.type === "turn.completed") {
          assert.equal(String(firstCompleted.value.turnId), String(firstTurn.turnId));
        }

        const secondTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "second",
          attachments: [],
        });

        const secondCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-rollback",
          uuid: "result-second",
        } as unknown as SDKMessage);

        const secondCompleted = yield* Fiber.join(secondCompletedFiber);
        assert.equal(secondCompleted._tag, "Some");
        if (secondCompleted._tag === "Some" && secondCompleted.value.type === "turn.completed") {
          assert.equal(String(secondCompleted.value.turnId), String(secondTurn.turnId));
        }

        const threadBeforeRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadBeforeRollback.turns.length, 2);

        const rolledBack = yield* adapter.rollbackThread(session.threadId, 1);
        assert.equal(rolledBack.turns.length, 1);
        assert.equal(rolledBack.turns[0]?.id, firstTurn.turnId);

        const threadAfterRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadAfterRollback.turns.length, 1);
        assert.equal(threadAfterRollback.turns[0]?.id, firstTurn.turnId);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("updates model on sendTurn when model override is provided", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-4-6"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("updates model on sendTurn for the adapter's bound custom instance id", () => {
    const customInstanceId = ProviderInstanceId.make("claude_openrouter");
    const harness = makeHarness({ instanceId: customInstanceId });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: {
          instanceId: customInstanceId,
          model: "openai/gpt-5.5",
        },
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["openai/gpt-5.5"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "does not re-set the Claude model when the session already uses the same effective API model",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const modelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        };

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection,
          runtimeMode: "full-access",
        });

        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          modelSelection,
          attachments: [],
        });
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "claude-session-same-model",
          uuid: "result-same-model-first-turn",
          user_message_uuid: firstTurn.turnId,
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello again",
          modelSelection,
          attachments: [],
        });

        assert.deepEqual(harness.query.setModelCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("re-sets the Claude model when the effective API model changes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const firstTurn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "contextWindow", value: "1m" }],
        ),
        attachments: [],
      });
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "claude-session-model-change",
        uuid: "result-model-change-first-turn",
        user_message_uuid: firstTurn.turnId,
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello again",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-4-6[1m]", "claude-opus-4-6"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("starts the Claude query in plan mode for a first plan turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "plan",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this for me",
        interactionMode: "plan",
        attachments: [],
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "plan");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("switches an established Claude session into Auto mode through the SDK", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      const firstTurn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "inspect this",
        interactionMode: "default",
        attachments: [],
      });
      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-auto-transition",
        uuid: "result-auto-transition",
        user_message_uuid: firstTurn.turnId,
      } as unknown as SDKMessage);
      yield* Fiber.join(turnCompletedFiber);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "continue in auto mode",
        interactionMode: "auto",
        attachments: [],
      });

      assert.deepEqual(harness.query.setPermissionModeCalls, ["auto"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.each(["init", "status"] as const)(
    "uses native %s permission mode on the next explicit turn",
    (subtype) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
          interactionMode: "auto",
        });
        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "Inspect this.",
          interactionMode: "auto",
          attachments: [],
        });
        const turnCompleted = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);
        const sessionId = "sdk-session-native-permission-mode";
        const nativeModeReport = {
          type: "system",
          session_id: sessionId,
          uuid: "12345678-1234-4234-8234-123456789abc",
          permissionMode: "default",
        } as const;
        harness.query.emit(
          subtype === "status"
            ? { ...nativeModeReport, subtype, status: null }
            : {
                ...nativeModeReport,
                subtype,
                apiKeySource: "none" as const,
                claude_code_version: "2.1.346",
                cwd: process.cwd(),
                tools: [],
                mcp_servers: [],
                model: "claude-sonnet-5",
                slash_commands: [],
                output_style: "default",
                skills: [],
                plugins: [],
              },
        );
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: sessionId,
          uuid: "result-native-permission-mode",
          user_message_uuid: firstTurn.turnId,
        } as unknown as SDKMessage);
        yield* Fiber.join(turnCompleted);

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "Continue in Auto.",
          interactionMode: "auto",
          attachments: [],
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, ["auto"]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect.each(["named receipt", "status before empty receipt"] as const)(
    "keeps the applied permission mode and blocks a mismatched Claude prompt from $0",
    (report) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "Inspect this.",
          interactionMode: "default",
          attachments: [],
        });
        const turnCompleted = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-permission-mode-mismatch",
          uuid: "result-permission-mode-mismatch",
          user_message_uuid: firstTurn.turnId,
        } as unknown as SDKMessage);
        yield* Fiber.join(turnCompleted);

        const receipt = Promise.withResolvers<undefined>();
        const requestStarted = Promise.withResolvers<void>();
        harness.query.permissionModeReceipt = () => {
          requestStarted.resolve();
          return report === "named receipt" ? { mode: "bypassPermissions" } : receipt.promise;
        };
        const deniedFiber = yield* Effect.flip(
          adapter.sendTurn({
            threadId: session.threadId,
            input: "Only make a plan.",
            interactionMode: "plan",
            attachments: [],
          }),
        ).pipe(Effect.forkChild);
        yield* Effect.promise(() => requestStarted.promise);
        if (report === "status before empty receipt") {
          const overlappingSend = yield* Effect.flip(
            adapter.sendTurn({
              threadId: session.threadId,
              input: "Concurrent send in the old mode.",
              interactionMode: "default",
            }),
          );
          assert.equal(overlappingSend._tag, "ProviderAdapterPermissionModeChangePendingError");
          assert.deepEqual(harness.query.setPermissionModeCalls, ["plan"]);
          assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, undefined);
          const modeReported = yield* Stream.filter(
            adapter.streamEvents,
            (event) => event.raw?.method === "claude/system/status",
          ).pipe(Stream.runHead, Effect.forkChild);
          harness.query.emit({
            type: "system",
            subtype: "status",
            session_id: "sdk-session-permission-mode-mismatch",
            uuid: "12345678-1234-4234-8234-123456789abc",
            permissionMode: "bypassPermissions",
            status: null,
          });
          yield* Fiber.join(modeReported);
          receipt.resolve(undefined);
        }
        const denied = yield* Fiber.join(deniedFiber);
        assert.equal(denied._tag, "ProviderAdapterRequestError");
        assert.include(denied.message, "bypassPermissions");
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, undefined);

        // An older host can acknowledge a successful change without a mode.
        harness.query.permissionModeReceipt = () => undefined;
        const retry = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "Try the plan again.",
          interactionMode: "plan",
          attachments: [],
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, ["plan", "plan"]);
        const prompts = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 2),
        );
        assert.deepEqual(
          prompts.map((prompt) => String(prompt.uuid)),
          [firstTurn.turnId, retry.turnId],
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect.each(["stop session", "interrupt turn"] as const)(
    "honors %s while the unused Claude query is closing for a reopen",
    (operation) => {
      const query = new PendingReadClaudeQuery(true);
      let creations = 0;
      const layer = Layer.effect(
        ClaudeAdapter,
        makeClaudeAdapter(decodeClaudeSettings({}), {
          createQuery: () => {
            creations++;
            return creations === 1 ? query : new FakeClaudeQuery();
          },
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest("/tmp/claude-adapter-test", "/tmp")),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Effect.promise(() => query.readStarted);
        const change = yield* adapter
          .sendTurn({ threadId: THREAD_ID, input: "Only plan.", interactionMode: "plan" })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.promise(() => query.closing.promise);
        assert.equal(yield* adapter.hasSession(THREAD_ID), true);
        const staleInterrupt = yield* adapter
          .interruptTurn(THREAD_ID, TurnId.make("already-finished"))
          .pipe(Effect.flip);
        assert.equal(staleInterrupt._tag, "ProviderAdapterRequestError");
        const stop = yield* (
          operation === "stop session"
            ? adapter.stopSession(THREAD_ID)
            : adapter.interruptTurn(THREAD_ID)
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        query.releaseRetirement();
        yield* Fiber.join(stop);
        assert.equal((yield* Fiber.join(change))._tag, "ProviderAdapterSessionClosedError");
        assert.equal(creations, 1);
        assert.equal(query.closeCalls, 1);
        assert.deepEqual(query.interruptCalls, []);
        assert.equal(yield* adapter.hasSession(THREAD_ID), false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reopens an unused resumed Claude query read before the first Plan send", () => {
    const replacementQuery = new FakeClaudeQuery();
    const harness = makeHarness({ replacementQuery });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const resume = "550e8400-e29b-41d4-a716-446655440000";
      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        runtimeMode: "full-access",
        resumeCursor: { threadId: RESUME_THREAD_ID, resume, turnCount: 3 },
      });
      yield* adapter.readThread(session.threadId);
      const first = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Only plan.",
        interactionMode: "plan",
      });
      assert.equal(harness.query.closeCalls, 1);
      assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "plan");
      assert.equal(harness.getLastCreateQueryInput()?.options.resume, resume);
      assert.deepEqual(first.resumeCursor, session.resumeCursor);
      assert.deepEqual(replacementQuery.setPermissionModeCalls, []);
      const blocked = yield* Effect.flip(
        adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: first.turnId,
          input: "Use Auto instead.",
          interactionMode: "auto",
        }),
      );
      assert.equal(blocked._tag, "ProviderAdapterPermissionModeChangePendingError");
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: first.turnId,
        input: "Include a test plan.",
        interactionMode: "plan",
      });
      const prompts = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      assert.deepEqual(prompts[1]?.message.content, [
        { type: "text", text: "Include a test plan." },
      ]);
      assert.deepEqual(replacementQuery.setPermissionModeCalls, []);
      assert.deepEqual(replacementQuery.interruptCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.each<{ runtimeMode: RuntimeMode; expectedBase: PermissionMode }>([
    { runtimeMode: "full-access", expectedBase: "bypassPermissions" },
    { runtimeMode: "approval-required", expectedBase: "default" },
    { runtimeMode: "auto-accept-edits", expectedBase: "acceptEdits" },
  ])(
    "restores $expectedBase permission mode after plan turn ($runtimeMode)",
    ({ runtimeMode, expectedBase }) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode,
          interactionMode: "plan",
        });

        // First turn in plan mode
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "plan this",
          interactionMode: "plan",
          attachments: [],
        });

        // Complete the turn so we can send another
        const turnCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: `sdk-session-${runtimeMode}`,
          uuid: `result-${runtimeMode}`,
        } as unknown as SDKMessage);

        yield* Fiber.join(turnCompletedFiber);

        // Second turn back to default
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "now do it",
          interactionMode: "default",
          attachments: [],
        });

        assert.deepEqual(harness.query.setPermissionModeCalls, [expectedBase]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("skips redundant default permission mode control request on first sendTurn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        interactionMode: "default",
        attachments: [],
      });

      assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "bypassPermissions");
      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not call setPermissionMode when interactionMode is absent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("captures ExitPlanMode as a proposed plan and denies auto-exit", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "plan",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "ExitPlanMode",
        {
          plan: "# Ship it\n\n- one\n- two",
          allowedPrompts: [{ tool: "Bash", prompt: "run tests" }],
        },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-exit-1",
          requestId: "permission-request-exit-1",
        },
      );

      const proposedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Ship it\n\n- one\n- two");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-exit-1"),
      });

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "deny");
      const deniedResult = permissionResult as PermissionResult & {
        message?: string;
      };
      assert.equal(deniedResult.message?.includes("captured your proposed plan"), true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("extracts proposed plans from assistant ExitPlanMode snapshots", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "plan",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const proposedEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.proposed.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-exit-plan",
        uuid: "assistant-exit-plan",
        parent_tool_use_id: null,
        message: {
          model: "claude-opus-4-6",
          id: "msg-exit-plan",
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tool-exit-2",
              name: "ExitPlanMode",
              input: {
                plan: "# Final plan\n\n- capture it",
              },
            },
          ],
          stop_reason: null,
          stop_sequence: null,
          usage: {},
        },
      } as unknown as SDKMessage);

      const proposedEvent = yield* Fiber.join(proposedEventFiber);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Final plan\n\n- capture it");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-exit-2"),
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("handles AskUserQuestion via user-input.requested/resolved lifecycle", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // Start session in approval-required mode so canUseTool fires.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      // Drain the session startup events (started, configured, state.changed).
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "question turn",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-user-input-1",
        uuid: "stream-user-input-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-user-input-thread",
          },
        },
      } as unknown as SDKMessage);

      const threadStarted = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(threadStarted._tag, "Some");
      if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
        return;
      }

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      // Simulate Claude calling AskUserQuestion with structured questions.
      const askInput = {
        questions: [
          {
            question: "Which framework?",
            header: "Framework",
            options: [
              { label: "React", description: "React.js" },
              { label: "Vue", description: "Vue.js" },
            ],
            multiSelect: false,
          },
        ],
      };

      const questionController = new AbortController();
      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: questionController.signal,
        toolUseID: "tool-ask-1",
        requestId: "permission-request-ask-1",
      });

      // The adapter should emit a user-input.requested event.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some") {
        return;
      }
      assert.equal(requestedEvent.value.type, "user-input.requested");
      if (requestedEvent.value.type !== "user-input.requested") {
        return;
      }
      const requestId = requestedEvent.value.requestId;
      assert.equal(typeof requestId, "string");
      assert.equal(requestedEvent.value.payload.questions.length, 1);
      assert.equal(requestedEvent.value.payload.questions[0]?.question, "Which framework?");
      // Regression for #2388: `id` must equal the full question text so the
      // UI's draft-answer key matches what the SDK looks up downstream.
      assert.equal(requestedEvent.value.payload.questions[0]?.id, "Which framework?");
      assert.deepEqual(requestedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-ask-1"),
      });

      // Respond with the user's answers.
      yield* adapter.respondToUserInput(session.threadId, ApprovalRequestId.make(requestId!), {
        "Which framework?": "React",
      });

      // The adapter should emit a user-input.resolved event.
      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some") {
        return;
      }
      assert.equal(resolvedEvent.value.type, "user-input.resolved");
      if (resolvedEvent.value.type !== "user-input.resolved") {
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {
        "Which framework?": "React",
      });
      assert.deepEqual(resolvedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-ask-1"),
      });

      // The canUseTool promise should resolve with the answers in SDK format.
      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal(getEventListeners(questionController.signal, "abort").length, 0);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Which framework?": "React" });
      // Original questions should be passed through.
      assert.deepEqual(updatedInput.questions, askInput.questions);

      // Compatibility check for #2388: the answers shape we hand to the SDK
      // must produce a non-empty rendered tool_result on BOTH SDK iteration
      // patterns we have seen, so we don't regress the issue and we don't
      // break users still on the older Claude CLI.
      const sdkAnswers = updatedInput.answers as Record<string, unknown>;
      const sdkQuestions = updatedInput.questions as ReadonlyArray<{
        readonly question: string;
      }>;

      // Claude CLI 2.1.119 — key-agnostic Object.entries iteration. Any key
      // works here, but it must at least round-trip into a non-empty string.
      const v119Rendered = Object.entries(sdkAnswers)
        .map(([key, value]) => `"${key}"="${String(value)}"`)
        .join(", ");
      assert.equal(v119Rendered, '"Which framework?"="React"');

      // Claude CLI 2.1.121 — lookup by full question text. This is the path
      // that regressed in #2388 when the answers were keyed by `header`.
      const v121Rendered = sdkQuestions
        .map(({ question }) => {
          const answer = sdkAnswers[question];
          return answer === undefined ? null : `"${question}"="${String(answer)}"`;
        })
        .filter((entry): entry is string => entry !== null)
        .join(", ");
      assert.notEqual(v121Rendered, "", "Expected non-empty SDK 2.1.121 tool_result (#2388)");
      assert.equal(v121Rendered, '"Which framework?"="React"');
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("routes AskUserQuestion through user-input flow even in full-access mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // Upstream handles ordinary full-access tools without a host callback.
      // AskUserQuestion should still go through the user-input flow.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const askInput = {
        questions: [
          {
            question: "Deploy to which env?",
            header: "Env",
            options: [
              { label: "Staging", description: "Staging environment" },
              { label: "Production", description: "Production environment" },
            ],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-2",
        requestId: "permission-request-ask-2",
      });

      // Should still get user-input.requested even in full-access mode.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      const requestId = requestedEvent.value.requestId;

      yield* adapter.respondToUserInput(session.threadId, ApprovalRequestId.make(requestId!), {
        "Deploy to which env?": "Staging",
      });

      // Drain the resolved event.
      yield* Stream.runHead(adapter.streamEvents);

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Deploy to which env?": "Staging" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("denies an already cancelled AskUserQuestion without waiting for an answer", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const controller = new AbortController();
      controller.abort();
      const result = yield* Effect.promise(() =>
        harness.getLastCreateQueryInput()!.options.canUseTool!(
          "AskUserQuestion",
          { questions: [{ question: "Continue?", options: [], multiSelect: false }] },
          {
            signal: controller.signal,
            toolUseID: "cancelled-question",
            requestId: "cancelled-question",
          },
        ),
      );
      assert.deepEqual(result, { behavior: "deny", message: "User cancelled tool execution." });
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("denies AskUserQuestion when the waiting turn is aborted", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const controller = new AbortController();
      const permissionPromise = canUseTool(
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Continue?",
              header: "Continue",
              options: [{ label: "Yes", description: "Proceed" }],
              multiSelect: false,
            },
          ],
        },
        {
          signal: controller.signal,
          toolUseID: "tool-ask-abort",
          requestId: "permission-request-ask-abort",
        },
      );

      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      assert.equal(requestedEvent.value.threadId, session.threadId);

      controller.abort();

      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some" || resolvedEvent.value.type !== "user-input.resolved") {
        assert.fail("Expected user-input.resolved event");
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {});

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permissionResult, {
        behavior: "deny",
        message: "User cancelled tool execution.",
      } satisfies PermissionResult);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("writes provider-native observability records when enabled", () => {
    const nativeEvents: Array<{
      event?: {
        provider?: string;
        method?: string;
        threadId?: string;
        turnId?: string;
      };
    }> = [];
    const nativeThreadIds: Array<string | null> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-native-events",
        write: (event, threadId) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          nativeThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-native-log",
        uuid: "stream-native-log",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-native-log",
        uuid: "result-native-log",
      } as unknown as SDKMessage);

      const turnCompleted = yield* Fiber.join(turnCompletedFiber);
      assert.equal(turnCompleted._tag, "Some");

      assert.equal(nativeEvents.length > 0, true);
      assert.equal(
        nativeEvents.some((record) => record.event?.provider === "claudeAgent"),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) =>
            String(
              (record.event as { readonly providerThreadId?: string } | undefined)
                ?.providerThreadId,
            ) === "sdk-session-native-log",
        ),
        true,
      );
      assert.equal(
        nativeEvents.some((record) => String(record.event?.turnId) === String(turn.turnId)),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) => record.event?.method === "claude/stream_event/content_block_delta/text_delta",
        ),
        true,
      );
      assert.equal(
        nativeThreadIds.every((threadId) => threadId === String(THREAD_ID)),
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });
});
