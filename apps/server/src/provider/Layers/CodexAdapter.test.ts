// @effect-diagnostics nodeBuiltinImport:off
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApprovalRequestId,
  CodexSettings,
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderItemId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderSession,
  type ProviderThreadGoal,
  type ProviderThreadGoalSetInput,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT } from "@cafecode/shared/codexCompaction";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import { withCodexDelegationRequest } from "../CodexDelegation.ts";
import type { CodexModelCatalog } from "../CodexModelCatalog.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, vi } from "@effect/vitest";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as CodexErrors from "effect-codex-app-server/errors";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "../Errors.ts";
import type { CodexAdapterShape } from "../Services/CodexAdapter.ts";
import { ProviderJournalBackpressure } from "../providerRuntimeOutputSampling.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import {
  type CodexSessionRuntimeOptions,
  type CodexSessionRuntimeSendTurnInput,
  type CodexSessionRuntimeSteerTurnInput,
  type CodexSessionRuntimeShape,
  type CodexThreadSnapshot,
} from "./CodexSessionRuntime.ts";
import { makeCodexAdapter } from "./CodexAdapter.ts";
import { fallbackCodexModelsFromSettings } from "./CodexProvider.ts";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

// Test-local service tag so the rest of the file can keep using `yield* CodexAdapter`.
class CodexAdapter extends Context.Service<CodexAdapter, CodexAdapterShape>()(
  "test/CodexAdapter",
) {}

const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asItemId = (value: string): ProviderItemId => ProviderItemId.make(value);

class FakeCodexRuntime implements CodexSessionRuntimeShape {
  private readonly eventQueue = Effect.runSync(Queue.unbounded<ProviderEvent>());
  private readonly now = "2026-01-01T00:00:00.000Z";

  public readonly startImpl = vi.fn(() =>
    Promise.resolve({
      provider: ProviderDriverKind.make("codex"),
      status: "ready" as const,
      runtimeMode: this.options.runtimeMode,
      threadId: this.options.threadId,
      cwd: this.options.cwd,
      ...(this.options.model ? { model: this.options.model } : {}),
      createdAt: this.now,
      updatedAt: this.now,
    } satisfies ProviderSession),
  );

  public readonly sendTurnImpl = vi.fn(
    (_input: CodexSessionRuntimeSendTurnInput): Promise<ProviderTurnStartResult> =>
      Promise.resolve({
        threadId: this.options.threadId,
        turnId: asTurnId("turn-1"),
      }),
  );

  public readonly steerTurnImpl = vi.fn(
    (_input: CodexSessionRuntimeSteerTurnInput): Promise<ProviderTurnStartResult> =>
      Promise.resolve({
        threadId: this.options.threadId,
        turnId: asTurnId("turn-1"),
      }),
  );

  public readonly interruptTurnImpl = vi.fn(
    (_turnId: TurnId | undefined, _ownsSession: () => boolean): Promise<void> =>
      Promise.resolve(undefined),
  );

  public readonly readThreadImpl = vi.fn(
    (): Promise<CodexThreadSnapshot> =>
      Promise.resolve({
        threadId: "provider-thread-1",
        turns: [],
      }),
  );

  public readonly rollbackThreadImpl = vi.fn(
    (_numTurns: number): Promise<CodexThreadSnapshot> =>
      Promise.resolve({
        threadId: "provider-thread-1",
        turns: [],
      }),
  );

  public readonly respondToRequestImpl = vi.fn(
    (_requestId: ApprovalRequestId, _decision: ProviderApprovalDecision): Promise<void> =>
      Promise.resolve(undefined),
  );

  public readonly respondToUserInputImpl = vi.fn(
    (_requestId: ApprovalRequestId, _answers: ProviderUserInputAnswers): Promise<void> =>
      Promise.resolve(undefined),
  );

  public readonly closeImpl = vi.fn(() => Promise.resolve(undefined));

  readonly options: CodexSessionRuntimeOptions;

  constructor(options: CodexSessionRuntimeOptions) {
    this.options = options;
  }

  start() {
    return Effect.promise(() => this.startImpl());
  }

  getSession = Effect.promise(() => this.startImpl());

  sendTurn(input: CodexSessionRuntimeSendTurnInput) {
    return Effect.promise(() => this.sendTurnImpl(input));
  }

  steerTurn(input: CodexSessionRuntimeSteerTurnInput) {
    return Effect.promise(() => this.steerTurnImpl(input));
  }

  interruptTurn(turnId: TurnId | undefined, ownsSession: () => boolean) {
    return Effect.promise(() => this.interruptTurnImpl(turnId, ownsSession)).pipe(
      Effect.as(ownsSession),
    );
  }

  getGoal = Effect.succeed<ProviderThreadGoal | null>(null);

  setGoal(input: Omit<ProviderThreadGoalSetInput, "threadId">) {
    return Effect.succeed({
      threadId: this.options.threadId,
      objective: input.objective ?? "Test goal",
      status: input.status ?? "active",
      tokenBudget: input.tokenBudget ?? null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: this.now,
      updatedAt: this.now,
    } satisfies ProviderThreadGoal);
  }

  clearGoal = Effect.succeed({ cleared: true });

  readThread = Effect.promise(() => this.readThreadImpl());

  rollbackThread(numTurns: number) {
    return Effect.promise(() => this.rollbackThreadImpl(numTurns));
  }

  respondToRequest(requestId: ApprovalRequestId, decision: ProviderApprovalDecision) {
    return Effect.promise(() => this.respondToRequestImpl(requestId, decision));
  }

  respondToUserInput(requestId: ApprovalRequestId, answers: ProviderUserInputAnswers) {
    return Effect.promise(() => this.respondToUserInputImpl(requestId, answers));
  }

  get events() {
    return Stream.fromQueue(this.eventQueue);
  }

  close = Effect.promise(() => this.closeImpl()).pipe(
    Effect.andThen(Queue.shutdown(this.eventQueue)),
  );

  emit(event: ProviderEvent) {
    return Queue.offer(this.eventQueue, event).pipe(Effect.asVoid);
  }
}

function makeRuntimeFactory() {
  const runtimes: Array<FakeCodexRuntime> = [];
  const factory = vi.fn((options: CodexSessionRuntimeOptions) => {
    const runtime = new FakeCodexRuntime(options);
    runtimes.push(runtime);
    return Effect.succeed(runtime);
  });

  return {
    factory,
    get lastRuntime(): FakeCodexRuntime | undefined {
      return runtimes.at(-1);
    },
  };
}

function makeScopedRuntimeFactory(options?: { readonly failConstruction?: boolean }) {
  const runtimes: Array<FakeCodexRuntime> = [];
  const releasedThreadIds: Array<ThreadId> = [];

  const factory = vi.fn((runtimeOptions: CodexSessionRuntimeOptions) =>
    Effect.gen(function* () {
      yield* Scope.Scope;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          releasedThreadIds.push(runtimeOptions.threadId);
        }),
      );

      if (options?.failConstruction) {
        return yield* new CodexErrors.CodexAppServerSpawnError({
          command: `${runtimeOptions.binaryPath} app-server`,
          cause: new Error("runtime construction failed"),
        });
      }

      const runtime = new FakeCodexRuntime(runtimeOptions);
      runtimes.push(runtime);
      return runtime;
    }),
  );

  return {
    factory,
    releasedThreadIds,
    get lastRuntime(): FakeCodexRuntime | undefined {
      return runtimes.at(-1);
    },
  };
}

const providerSessionDirectoryTestLayer = Layer.succeed(ProviderSessionDirectory, {
  upsert: () => Effect.void,
  getProvider: () =>
    Effect.die(new Error("ProviderSessionDirectory.getProvider is not used in test")),
  getBinding: () => Effect.succeed(Option.none()),
  listThreadIds: () => Effect.succeed([]),
  listBindings: () => Effect.succeed([]),
});

const validationRuntimeFactory = makeRuntimeFactory();
const testFastModelCatalog = Effect.succeed({
  modelCatalogSource: "native",
  models: ["gpt-6-astra", "gpt-5.3-codex"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", type: "boolean", label: "Fast Mode" }],
    }),
  })),
} as const);
it.effect("reads custom guidance into the Codex session without changing user input", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    fs.writeFileSync(config.systemPromptPath, "  Follow project rules.  ", "utf8");
    const runtimeFactory = makeRuntimeFactory();
    const adapter = yield* makeCodexAdapter(decodeCodexSettings({}), {
      makeRuntime: runtimeFactory.factory,
    });
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("native-custom"),
      runtimeMode: "approval-required",
    });
    assert.equal(runtimeFactory.lastRuntime?.options.customInstructions, "Follow project rules.");
    yield* adapter.sendTurn({
      threadId: asThreadId("native-custom"),
      input: "Implement the feature.",
    });
    assert.equal(
      runtimeFactory.lastRuntime?.sendTurnImpl.mock.calls[0]?.[0].input,
      "Implement the feature.",
    );
  }).pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "club-native-custom-" })),
    Effect.provide(providerSessionDirectoryTestLayer),
    Effect.provide(ServerSettingsService.layerTest()),
    Effect.provide(NodeServices.layer),
  ),
);
const validationLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      // Paid routes are opt-in per instance; these tests exercise the Fast /
      // Ultra Fast tier plumbing, so the policy is explicitly allowed here.
      const codexConfig = decodeCodexSettings({ allowPaidUsage: true });
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: validationRuntimeFactory.factory,
        loadNativeModelCatalog: testFastModelCatalog,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

it.effect("samples native command output before the detached journal handoff", () =>
  Effect.gen(function* () {
    const runtimeFactory = makeRuntimeFactory();
    const adapter = yield* makeCodexAdapter(decodeCodexSettings({}), {
      makeRuntime: runtimeFactory.factory,
    }).pipe(Effect.provideService(ProviderJournalBackpressure, true));
    const threadId = asThreadId("thread-sampled");
    const turnId = asTurnId("turn-sampled");
    const itemId = asItemId("command");
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("codex"),
      threadId,
      runtimeMode: "approval-required",
    });
    const runtime = runtimeFactory.lastRuntime;
    assert.ok(runtime);
    const output: ProviderEvent = {
      id: asEventId("output-template"),
      kind: "notification",
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      method: "item/commandExecution/outputDelta",
      threadId,
      turnId,
      itemId,
      payload: { threadId: "native-root", turnId, itemId, delta: "output" },
    };
    for (let index = 0; index < 12; index += 1) {
      yield* runtime.emit({ ...output, id: asEventId(`output-${index}`) });
    }
    yield* runtime.emit({
      ...output,
      id: asEventId("child-output"),
      payload: { threadId: "native-child", turnId: "native-child-turn", itemId, delta: "child" },
    });
    const assistantId = asEventId("first-assistant-after-output");
    yield* runtime.emit({
      ...output,
      id: assistantId,
      itemId: asItemId("assistant"),
      method: "item/agentMessage/delta",
      payload: { threadId: "native-root", turnId, itemId: "assistant", delta: "assistant" },
    });
    const retained = yield* adapter.streamEvents.pipe(
      Stream.takeUntil((event) => event.eventId === assistantId),
      Stream.runCollect,
    );
    assert.deepEqual(
      retained.map((event) => event.eventId),
      [
        ...Array.from({ length: 8 }, (_, index) => asEventId(`output-${index}`)),
        asEventId("child-output"),
        assistantId,
      ],
    );
  }).pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Effect.provide(providerSessionDirectoryTestLayer),
    Effect.provide(ServerSettingsService.layerTest()),
    Effect.provide(NodeServices.layer),
  ),
);

validationLayer("CodexAdapterLive validation", (it) => {
  it.effect("returns validation error for non-codex provider on startSession", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const result = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("claudeAgent"),
          threadId: asThreadId("thread-1"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.deepStrictEqual(
        result.failure,
        new ProviderAdapterValidationError({
          provider: ProviderDriverKind.make("codex"),
          operation: "startSession",
          issue: "Expected provider 'codex' but received 'claudeAgent'.",
        }),
      );
      assert.equal(validationRuntimeFactory.factory.mock.calls.length, 0);
    }),
  );
  it.effect("defaults new Codex sessions and subsequent turns to explicit standard speed", () =>
    Effect.gen(function* () {
      validationRuntimeFactory.factory.mockClear();
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("default-fast-off"),
        runtimeMode: "full-access",
      });
      assert.equal(validationRuntimeFactory.factory.mock.calls[0]?.[0].serviceTier, "default");
      const runtime = validationRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      for (const fastMode of [true, undefined, false]) {
        yield* Effect.ignore(
          adapter.sendTurn({
            threadId: asThreadId("default-fast-off"),
            input: "hello",
            modelSelection: createModelSelection(
              ProviderInstanceId.make("codex"),
              "gpt-6-astra",
              fastMode === undefined ? [] : [{ id: "fastMode", value: fastMode }],
            ),
            attachments: [],
          }),
        );
        assert.equal(
          runtime.sendTurnImpl.mock.lastCall?.[0].serviceTier,
          fastMode === true ? "priority" : "default",
        );
      }
    }),
  );

  it.effect("maps Codex model options and thread-bound agent limits before session start", () =>
    Effect.gen(function* () {
      validationRuntimeFactory.factory.mockClear();
      const adapter = yield* CodexAdapter;

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        codexSubagentThreadLimit: 16,
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "fastMode", value: true },
        ]),
        runtimeMode: "full-access",
      });

      const runtimeInput = validationRuntimeFactory.factory.mock.calls[0]?.[0];
      assert.ok(runtimeInput?.agentBrowserMcp);
      assert.match(runtimeInput.agentBrowserMcp.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      assert.match(runtimeInput.agentBrowserMcp.authorization, /^Bearer [A-Za-z0-9_-]{40,}$/);
      assert.equal(runtimeInput.agentBrowserMcp.threadId, asThreadId("thread-1"));
      assert.equal(
        runtimeInput.agentBrowserMcp.providerInstanceId,
        ProviderInstanceId.make("codex"),
      );
      const {
        agentBrowserMcp: _agentBrowserMcp,
        transportPolicy,
        ...runtimeInputWithoutAgentBrowser
      } = runtimeInput;
      // Default operator policy: HTTPS Responses transport only.
      assert.equal(transportPolicy?.responsesWebsockets, "disabled");
      assert.equal(transportPolicy?.reason, "operator_policy_https_only");
      assert.deepStrictEqual(runtimeInputWithoutAgentBrowser, {
        appServerCwd: path.join(process.cwd(), "userdata"),
        binaryPath: "codex",
        codexSubagentThreadLimit: 16,
        cwd: process.cwd(),
        model: "gpt-5.3-codex",
        ossMode: false,
        modelProvider: "openai",
        providerInstanceId: ProviderInstanceId.make("codex"),
        serviceTier: "priority",
        threadId: asThreadId("thread-1"),
        effort: "high",
        runtimeMode: "full-access",
        autoCompactTokenLimit: CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT,
        ultraCaching: false,
      });
    }),
  );
});

const sessionRuntimeFactory = makeRuntimeFactory();
const persistentAstraModel = {
  slug: "gpt-6.3-astra",
  name: "GPT-6.3 Astra",
  isCustom: false,
  capabilities: createModelCapabilities({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "persistent", label: "Persistent" }],
      },
    ],
  }),
};
const sessionErrorLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({ allowPaidUsage: true });
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: sessionRuntimeFactory.factory,
        getModelCatalog: Effect.succeed({
          modelCatalogSource: "native",
          models: [
            {
              slug: "gpt-6-astra",
              name: "Astra",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  {
                    id: "serviceTier",
                    type: "select",
                    label: "Speed",
                    options: [
                      { id: "default", label: "Standard" },
                      { id: "priority", label: "Fast" },
                      { id: "ultrafast", label: "Ultra Fast" },
                    ],
                  },
                ],
              }),
            },
            {
              slug: "gpt-5.3-codex",
              name: "GPT-5.3 Codex",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [{ id: "fastMode", type: "boolean", label: "Fast Mode" }],
              }),
            },
            persistentAstraModel,
          ],
        }),
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

sessionErrorLayer("CodexAdapterLive session errors", (it) => {
  it.effect("checks Persistent for the exact model and instance independently of paid usage", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex-primary");
      const config = decodeCodexSettings({});
      const runtimeFactory = makeRuntimeFactory();
      const fallback = {
        models: fallbackCodexModelsFromSettings(config, "0.177.3"),
      };
      let nativeCatalog: CodexModelCatalog | undefined;
      const loadCatalog = vi.fn(() => nativeCatalog);
      const adapter = yield* makeCodexAdapter(config, {
        instanceId,
        makeRuntime: runtimeFactory.factory,
        getModelCatalog: Effect.succeed(fallback),
        loadNativeModelCatalog: Effect.sync(loadCatalog),
      });
      const persistent = createModelSelection(instanceId, persistentAstraModel.slug, [
        { id: "reasoningEffort", value: "persistent" },
        { id: "fastMode", value: true },
      ]);
      const threadId = asThreadId("persistent-admission");
      yield* adapter.startSession({
        threadId,
        runtimeMode: "approval-required",
        modelSelection: persistent,
      });
      assert.equal(runtimeFactory.factory.mock.lastCall?.[0].effort, "persistent");
      assert.equal(runtimeFactory.factory.mock.lastCall?.[0].serviceTier, "default");
      const runtime = runtimeFactory.lastRuntime;
      assert.ok(runtime);

      // A successful native list takes precedence over the cold-start fallback.
      for (const expected of ["low", null] as const) {
        nativeCatalog = {
          modelCatalogSource: "native",
          models: [
            {
              ...persistentAstraModel,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    options: [
                      { id: "cli-default", label: "CLI Default", isDefault: true },
                      ...(expected === "low" ? [{ id: "low", label: "Low" }] : []),
                    ],
                    currentValue: "cli-default",
                  },
                ],
              }),
            },
          ],
        };
        yield* adapter.startSession({
          threadId: asThreadId(`stale-persistent-${expected ?? "native-default"}`),
          runtimeMode: "approval-required",
          modelSelection: persistent,
        });
        assert.equal(runtimeFactory.factory.mock.lastCall?.[0].effort, expected);
        yield* adapter.sendTurn({ threadId, input: "hello", modelSelection: persistent });
        assert.equal(runtime.sendTurnImpl.mock.lastCall?.[0].effort, expected);
      }

      nativeCatalog = { modelCatalogSource: "native", models: [persistentAstraModel] };
      yield* adapter.sendTurn({ threadId, input: "hello", modelSelection: persistent });
      assert.equal(runtime.sendTurnImpl.mock.lastCall?.[0].effort, "persistent");
      assert.equal(runtime.sendTurnImpl.mock.lastCall?.[0].serviceTier, "default");

      yield* adapter.sendTurn({
        threadId,
        input: "hello",
        modelSelection: createModelSelection(instanceId, "gpt-6.2-sol", persistent.options),
      });
      assert.equal(runtime.sendTurnImpl.mock.lastCall?.[0].effort, "high");

      const readsBeforeOtherInstance = loadCatalog.mock.calls.length;
      yield* adapter.sendTurn({
        threadId,
        input: "hello",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("codex-secondary"),
          persistentAstraModel.slug,
          persistent.options,
        ),
      });
      assert.equal(runtime.sendTurnImpl.mock.lastCall?.[0].effort, "high");
      yield* adapter.sendTurn({
        threadId,
        input: "hello",
        modelSelection: createModelSelection(instanceId, persistentAstraModel.slug, [
          { id: "reasoningEffort", value: "xhigh" },
        ]),
      });
      assert.equal(runtime.sendTurnImpl.mock.lastCall?.[0].effort, "xhigh");
      assert.equal(loadCatalog.mock.calls.length, readsBeforeOtherInstance);
    }),
  );

  it.effect("uses the cold default when the native status catalog cannot be revalidated", () =>
    Effect.gen(function* () {
      const runtimeFactory = makeRuntimeFactory();
      const adapter = yield* makeCodexAdapter(decodeCodexSettings({}), {
        makeRuntime: runtimeFactory.factory,
        getModelCatalog: Effect.succeed({
          modelCatalogSource: "native",
          models: [{ slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null }],
        }),
        loadNativeModelCatalog: Effect.succeed(undefined),
      });
      yield* adapter.startSession({
        threadId: asThreadId("unverified-native-default"),
        runtimeMode: "approval-required",
      });
      assert.equal(runtimeFactory.factory.mock.lastCall?.[0].model, "gpt-6-astra");
    }),
  );
  it.effect.each([
    { modelProvider: "openai", slug: "gpt-6.3-astra", fastTier: "priority" },
    { modelProvider: "amazon-bedrock", slug: "openai.gpt-6.3-astra", fastTier: "default" },
    {
      modelProvider: "amazon-bedrock-runtime",
      slug: "global.openai.gpt-6.3-astra",
      fastTier: "default",
    },
  ] as const)(
    "uses the native $modelProvider default and checks paid tiers against its catalog",
    ({ modelProvider, slug, fastTier }) => {
      const runtimeFactory = makeRuntimeFactory();
      const layer = Layer.effect(
        CodexAdapter,
        makeCodexAdapter(decodeCodexSettings({ modelProvider, allowPaidUsage: true }), {
          makeRuntime: runtimeFactory.factory,
          getModelCatalog: Effect.succeed({
            modelCatalogSource: "native",
            models: [
              {
                slug,
                name: "Astra",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors:
                    modelProvider === "openai"
                      ? [{ id: "fastMode", type: "boolean", label: "Fast Mode" }]
                      : [],
                }),
              },
            ],
          }),
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const owner = ProviderInstanceId.make("codex");
        const threadId = asThreadId("native-model-default");
        yield* adapter.startSession({ threadId, runtimeMode: "approval-required" });
        const start = runtimeFactory.factory.mock.lastCall?.[0];
        assert.equal(start?.model, slug);
        assert.equal(start?.modelContextWindow, 200_000);
        assert.equal(start?.serviceTier, "default");

        const staleUltraFast = createModelSelection(owner, slug, [
          { id: "serviceTier", value: "ultrafast" },
          { id: "fastMode", value: true },
        ]);
        yield* adapter.startSession({
          threadId,
          runtimeMode: "approval-required",
          modelSelection: staleUltraFast,
        });
        assert.equal(runtimeFactory.factory.mock.lastCall?.[0].serviceTier, "default");
        const runtime = runtimeFactory.lastRuntime;
        yield* adapter.sendTurn({ threadId, input: "hello", modelSelection: staleUltraFast });
        assert.equal(runtime?.sendTurnImpl.mock.lastCall?.[0].serviceTier, "default");
        yield* adapter.sendTurn({
          threadId,
          input: "hello",
          modelSelection: createModelSelection(owner, slug, [{ id: "fastMode", value: true }]),
        });
        assert.equal(runtime?.sendTurnImpl.mock.lastCall?.[0].serviceTier, fastTier);
      }).pipe(Effect.provide(layer));
    },
  );
  it.effect(
    "sends explicit speed tiers at startup and on turns without leaking across instances",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const instanceId = ProviderInstanceId.make("codex");
        const selection = (tier: string, owner = instanceId) =>
          createModelSelection(owner, "gpt-6-astra", [
            { id: "serviceTier", value: tier },
            { id: "fastMode", value: true },
          ]);
        const threadId = asThreadId("speed-tiers");
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          modelSelection: selection("ultrafast"),
          runtimeMode: "full-access",
        });
        assert.equal(sessionRuntimeFactory.factory.mock.calls.at(-1)?.[0].serviceTier, "ultrafast");
        const runtime = sessionRuntimeFactory.lastRuntime;
        assert.ok(runtime);
        for (const [modelSelection, tier] of [
          [selection("ultrafast"), "ultrafast"],
          [selection("priority"), "priority"],
          [selection("default"), "default"],
          [selection("unsupported"), "default"],
          [undefined, "default"],
          [selection("ultrafast", ProviderInstanceId.make("other")), "default"],
        ] as const) {
          yield* adapter.sendTurn({
            threadId,
            input: "hello",
            ...(modelSelection ? { modelSelection } : {}),
          });
          assert.equal(runtime.sendTurnImpl.mock.calls.at(-1)?.[0].serviceTier, tier);
        }
      }),
  );
  it.effect(
    "forces the standard service tier at startup and on turns while paid usage is off",
    () => {
      const blockedRuntimeFactory = makeRuntimeFactory();
      const blockedLayer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          // Default provider settings: `allowPaidUsage` is off.
          const codexConfig = decodeCodexSettings({});
          assert.equal(codexConfig.allowPaidUsage, false);
          return yield* makeCodexAdapter(codexConfig, {
            makeRuntime: blockedRuntimeFactory.factory,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const instanceId = ProviderInstanceId.make("codex");
        const threadId = asThreadId("paid-usage-blocked");
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          modelSelection: createModelSelection(instanceId, "gpt-6-astra", [
            { id: "serviceTier", value: "ultrafast" },
          ]),
          runtimeMode: "full-access",
        });
        assert.equal(blockedRuntimeFactory.factory.mock.calls.at(-1)?.[0].serviceTier, "default");
        const runtime = blockedRuntimeFactory.lastRuntime;
        assert.ok(runtime);
        for (const options of [
          [{ id: "serviceTier", value: "ultrafast" }],
          [{ id: "serviceTier", value: "priority" }],
          [{ id: "fastMode", value: true }],
          [{ id: "serviceTier", value: "default" }],
        ] as const) {
          yield* adapter.sendTurn({
            threadId,
            input: "hello",
            modelSelection: createModelSelection(instanceId, "gpt-6-astra", [...options]),
          });
          assert.equal(runtime.sendTurnImpl.mock.calls.at(-1)?.[0].serviceTier, "default");
        }
      }).pipe(Effect.provide(blockedLayer));
    },
  );
  it.effect(
    "defaults effort to high and preserves explicit effort on resumed sessions and turns",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        for (const selected of [
          undefined,
          "default",
          "cliDefault",
          "cli-default",
          "low",
          "xhigh",
          "persistent",
        ] as const) {
          const expected =
            selected === "low" || selected === "xhigh" || selected === "persistent"
              ? selected
              : "high";
          const threadId = asThreadId(`effort-${selected ?? "unset"}`);
          const modelSelection = createModelSelection(
            ProviderInstanceId.make("codex"),
            "gpt-6.3-astra",
            selected ? [{ id: "reasoningEffort", value: selected }] : [],
          );
          yield* adapter.startSession({
            provider: ProviderDriverKind.make("codex"),
            threadId,
            modelSelection,
            resumeCursor: { threadId: "native-existing-thread" },
            runtimeMode: "full-access",
          });
          assert.equal(sessionRuntimeFactory.factory.mock.calls.at(-1)?.[0].effort, expected);
          assert.equal(
            sessionRuntimeFactory.factory.mock.calls.at(-1)?.[0].modelContextWindow,
            200_000,
          );
          assert.equal(
            sessionRuntimeFactory.factory.mock.calls.at(-1)?.[0].autoCompactTokenLimit,
            180_000,
          );
          const runtime = sessionRuntimeFactory.lastRuntime;
          assert.ok(runtime);
          yield* adapter.sendTurn({ threadId, input: "hello", modelSelection });
          assert.equal(runtime.sendTurnImpl.mock.calls.at(-1)?.[0].effort, expected);
          assert.equal(runtime.sendTurnImpl.mock.calls.at(-1)?.[0].serviceTier, "default");
        }
      }),
  );
  it.effect("returns a typed refusal when an older runtime lacks attachment support", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("attachment-unsupported-runtime");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const result = yield* adapter.codexThreadAttachments!({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        action: { kind: "list" },
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.equal(result.failure._tag, "ProviderAdapterRequestError");
    }),
  );

  it.effect("maps missing adapter sessions to ProviderAdapterSessionNotFoundError", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const result = yield* adapter
        .sendTurn({
          threadId: asThreadId("sess-never-started"),
          input: "hello",
          attachments: [],
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(result.failure._tag, "ProviderAdapterSessionNotFoundError");
      assert.equal(result.failure.provider, "codex");
      assert.equal(result.failure.threadId, "sess-never-started");
    }),
  );

  it.effect("maps codex model options before sending a turn", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-missing"),
        runtimeMode: "full-access",
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-missing"),
          input: "hello",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: true },
          ]),
          attachments: [],
        }),
      );

      assert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: withCodexDelegationRequest("hello", true, 16),
        model: "gpt-5.3-codex",
        effort: "high",
        serviceTier: "priority",
      });
    }),
  );

  it.effect("routes live steering through Codex turn/steer without turn-start overrides", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-steer"),
        runtimeMode: "full-access",
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.steerTurnImpl.mockClear();
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.steerTurn({
          threadId: asThreadId("sess-steer"),
          expectedTurnId: asTurnId("turn-active"),
          input: "keep going but narrow the scope",
          attachments: [],
        }),
      );

      assert.equal(runtime.sendTurnImpl.mock.calls.length, 0);
      assert.deepStrictEqual(runtime.steerTurnImpl.mock.calls[0]?.[0], {
        expectedTurnId: asTurnId("turn-active"),
        input: "keep going but narrow the scope",
      });
    }),
  );

  it.effect("sends the exact thread's delegation choice and worker ceiling", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("delegation-choice"),
        runtimeMode: "approval-required",
        codexSubagentThreadLimit: 64,
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      for (const enabled of [true, false]) {
        yield* adapter.sendTurn({
          threadId: asThreadId("delegation-choice"),
          input: "Review this project.",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6.1-sol", [
            { id: "codexSubagentThreadLimit", value: "64" },
            { id: "codexAutoDelegate", value: enabled },
          ]),
        });
        assert.equal(
          runtime.sendTurnImpl.mock.calls.at(-1)?.[0].input,
          withCodexDelegationRequest("Review this project.", enabled, 64),
        );
      }
    }),
  );

  it.effect("maps codex model options for the adapter's bound custom instance id", () => {
    const customInstanceId = ProviderInstanceId.make("codex_personal");
    const customRuntimeFactory = makeRuntimeFactory();
    const customLayer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        const codexConfig = decodeCodexSettings({ allowPaidUsage: true });
        return yield* makeCodexAdapter(codexConfig, {
          instanceId: customInstanceId,
          makeRuntime: customRuntimeFactory.factory,
          loadNativeModelCatalog: testFastModelCatalog,
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-custom-instance"),
        runtimeMode: "full-access",
      });
      const runtime = customRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-custom-instance"),
          input: "hello",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("codex_personal"),
            "gpt-5.3-codex",
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ),
          attachments: [],
        }),
      );

      assert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: withCodexDelegationRequest("hello", true, 16),
        model: "gpt-5.3-codex",
        effort: "high",
        serviceTier: "priority",
      });
    }).pipe(Effect.provide(customLayer));
  });

  it.effect(
    "propagates a configured Codex auto-compact token limit into runtime options and reported usage",
    () => {
      const customRuntimeFactory = makeRuntimeFactory();
      const customLayer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({ autoCompactTokenLimit: 150_000 });
          return yield* makeCodexAdapter(codexConfig, {
            makeRuntime: customRuntimeFactory.factory,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      return Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("sess-custom-auto-compact"),
          runtimeMode: "full-access",
        });
        const runtime = customRuntimeFactory.lastRuntime;
        assert.ok(runtime);
        assert.equal(runtime.options.autoCompactTokenLimit, 150_000);

        const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

        yield* runtime.emit({
          id: asEventId("evt-codex-thread-token-usage-updated-custom-limit"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("sess-custom-auto-compact"),
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "sess-custom-auto-compact",
            turnId: "turn-1",
            tokenUsage: {
              total: {
                inputTokens: 100,
                cachedInputTokens: 0,
                outputTokens: 6,
                reasoningOutputTokens: 0,
                totalTokens: 106,
              },
              last: {
                inputTokens: 100,
                cachedInputTokens: 0,
                outputTokens: 6,
                reasoningOutputTokens: 0,
                totalTokens: 106,
              },
              modelContextWindow: 258_400,
            },
          },
        } satisfies ProviderEvent);

        const firstEvent = yield* Fiber.join(firstEventFiber);
        assert.equal(firstEvent._tag, "Some");
        if (firstEvent._tag !== "Some") {
          return;
        }
        assert.equal(firstEvent.value.type, "thread.token-usage.updated");
        if (firstEvent.value.type !== "thread.token-usage.updated") {
          return;
        }
        assert.equal(firstEvent.value.payload.usage.autoCompactTokenLimit, 150_000);
      }).pipe(Effect.provide(customLayer));
    },
  );

  it.effect("applies the ultra-caching compaction ceiling to Codex runtime options", () => {
    const localRuntimeFactory = makeRuntimeFactory();
    const localLayer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        const codexConfig = decodeCodexSettings({
          autoCompactTokenLimit: 200_000,
          ultraCaching: true,
        });
        return yield* makeCodexAdapter(codexConfig, {
          makeRuntime: localRuntimeFactory.factory,
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-ultra-caching"),
        runtimeMode: "full-access",
      });

      const runtime = localRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      assert.equal(runtime.options.autoCompactTokenLimit, 120_000);
      assert.equal(runtime.options.ultraCaching, true);
    }).pipe(Effect.provide(localLayer));
  });

  it.effect.each(["gcp", "amazon-bedrock", "amazon-bedrock-runtime"] as const)(
    "routes %s through its native runtime and drops unsupported Persistent effort",
    (modelProvider) => {
      const localRuntimeFactory = makeRuntimeFactory();
      const localLayer = Layer.effect(
        CodexAdapter,
        makeCodexAdapter(decodeCodexSettings({ modelProvider }), {
          makeRuntime: localRuntimeFactory.factory,
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const threadId = asThreadId("native-cloud-thread");
        const modelSelection = createModelSelection(
          ProviderInstanceId.make("codex"),
          modelProvider === "gcp" ? "gpt-6.3-astra" : "global.openai.gpt-6.3-astra",
          [{ id: "reasoningEffort", value: "persistent" }],
        );
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          modelSelection,
          runtimeMode: "approval-required",
        });
        const input = localRuntimeFactory.factory.mock.calls[0]?.[0];
        assert.equal(input?.modelProvider, modelProvider);
        assert.equal(input?.transportPolicy, undefined);
        assert.equal(input?.runtimeMode, "approval-required");
        assert.equal(input?.model, modelSelection.model);
        assert.equal(input?.effort, "high");
        assert.equal(input?.modelContextWindow, 200_000);
        yield* adapter.sendTurn({ threadId, input: "hello", modelSelection });
        assert.equal(
          localRuntimeFactory.lastRuntime?.sendTurnImpl.mock.lastCall?.[0].effort,
          "high",
        );
      }).pipe(Effect.provide(localLayer));
    },
  );

  it.effect("propagates Codex OSS mode into runtime launch options", () => {
    const localRuntimeFactory = makeRuntimeFactory();
    const localLayer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        const codexConfig = decodeCodexSettings({ ossMode: true });
        return yield* makeCodexAdapter(codexConfig, {
          makeRuntime: localRuntimeFactory.factory,
          environment: {
            CODEX_OSS_BASE_URL: "http://192.168.20.15:1234/v1",
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-local-model"),
        runtimeMode: "full-access",
      });

      assert.equal(localRuntimeFactory.factory.mock.calls[0]?.[0].ossMode, true);
      assert.equal(
        localRuntimeFactory.factory.mock.calls[0]?.[0].environment?.CODEX_OSS_BASE_URL,
        "http://192.168.20.15:1234/v1",
      );
    }).pipe(Effect.provide(localLayer));
  });
});

const lifecycleRuntimeFactory = makeRuntimeFactory();
const lifecycleLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: lifecycleRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

function startLifecycleRuntime() {
  return Effect.gen(function* () {
    const adapter = yield* CodexAdapter;
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      runtimeMode: "full-access",
    });
    const runtime = lifecycleRuntimeFactory.lastRuntime;
    assert.ok(runtime);
    return { adapter, runtime };
  });
}

lifecycleLayer("CodexAdapterLive lifecycle", (it) => {
  it.effect("attributes trusted Codex plugin commands in the work log", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-plugin-command"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/started",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("command-1"),
        payload: {
          threadId: "provider-thread-1",
          turnId: "turn-1",
          startedAtMs: 1_767_225_600_000,
          item: {
            type: "commandExecution",
            id: "command-1",
            command: "node scripts/audit.mjs",
            commandActions: [],
            cwd: "/workspace",
            status: "inProgress",
            pluginId: "openai/security-audit",
            scriptPath: "scripts/audit.mjs",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "item.started") {
        return;
      }
      assert.equal(firstEvent.value.payload.itemType, "command_execution");
      assert.equal(firstEvent.value.payload.title, "Ran plugin command");
      assert.equal(
        firstEvent.value.payload.detail,
        "node scripts/audit.mjs\nPlugin: openai/security-audit (scripts/audit.mjs)",
      );
    }),
  );

  it.effect("does not promote unsafe plugin script paths into work-log attribution", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-plugin-command-unsafe-path"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/started",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("command-2"),
        payload: {
          threadId: "provider-thread-1",
          turnId: "turn-1",
          startedAtMs: 1_767_225_600_000,
          item: {
            type: "commandExecution",
            id: "command-2",
            command: "node ../private/audit.mjs",
            commandActions: [],
            cwd: "/workspace",
            status: "inProgress",
            pluginId: "openai/security-audit",
            scriptPath: "../private/audit.mjs",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "item.started") {
        return;
      }
      assert.equal(firstEvent.value.payload.title, "Ran plugin command");
      assert.equal(
        firstEvent.value.payload.detail,
        "node ../private/audit.mjs\nPlugin: openai/security-audit",
      );
    }),
  );

  it.effect("maps effective Codex thread settings without persisting sensitive fields", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-thread-settings-updated"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/settings/updated",
        threadId: asThreadId("thread-1"),
        payload: {
          threadId: "provider-thread-1",
          threadSettings: {
            activePermissionProfile: { id: ":workspace", extends: null },
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            collaborationMode: {
              mode: "default",
              settings: {
                model: "gpt-5.4",
                reasoning_effort: "ultra",
                developer_instructions: "private instructions must not enter debug logs",
              },
            },
            cwd: "/private/workspace",
            effort: "ultra",
            model: "gpt-5.4",
            modelProvider: "openai",
            personality: "pragmatic",
            sandboxPolicy: {
              type: "workspaceWrite",
              networkAccess: true,
              writableRoots: ["/private/workspace", "/private/secondary-root"],
            },
            serviceTier: "priority",
            summary: "detailed",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "session.configured") {
        return;
      }

      assert.deepStrictEqual(firstEvent.value.payload.config, {
        model: "gpt-5.4",
        modelProvider: "openai",
        effort: "ultra",
        serviceTier: "priority",
        personality: "pragmatic",
        summary: "detailed",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        activePermissionProfile: { id: ":workspace", extends: null },
        sandboxPolicy: { type: "workspaceWrite", networkAccess: true },
        collaborationMode: {
          mode: "default",
          settings: { model: "gpt-5.4", reasoningEffort: "ultra" },
        },
      });
      const rawPayload = firstEvent.value.raw?.payload as Record<string, unknown>;
      const rawSettings = rawPayload.threadSettings as Record<string, unknown>;
      const rawSandbox = rawSettings.sandboxPolicy as Record<string, unknown>;
      const rawCollaboration = rawSettings.collaborationMode as Record<string, unknown>;
      const rawCollaborationSettings = rawCollaboration.settings as Record<string, unknown>;
      assert.equal(Object.hasOwn(rawSettings, "cwd"), false);
      assert.equal(Object.hasOwn(rawSandbox, "writableRoots"), false);
      assert.equal(Object.hasOwn(rawCollaborationSettings, "developer_instructions"), false);
    }),
  );

  it.effect("maps completed agent message items to canonical item.completed events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-msg-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("msg_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg_1",
            text: "done",
            questions: [{ title: "Which approach?", options: ["A", "B"] }],
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.itemId, "msg_1");
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.itemType, "assistant_message");
      assert.deepEqual(firstEvent.value.payload.questions, [
        { title: "Which approach?", options: ["A", "B"] },
      ]);
    }),
  );

  it.effect("keeps completed agent message source whitespace intact for prefix repair", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      // Streamed deltas commit an exact UTF-16 prefix (for example " The").
      // Codex 0.154.0 item/completed text is the accumulated assistant source;
      // trimming it here would make the completion diverge from its own stream
      // and block ingestion's prefix-verified projection repair.
      const sourceText = " The final answer.\n";
      yield* runtime.emit({
        id: asEventId("evt-msg-whitespace"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("msg_ws"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg_ws",
            text: sourceText,
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.payload.itemType, "assistant_message");
      assert.equal(firstEvent.value.payload.detail, sourceText);
    }),
  );

  it.effect("emits no detail for an entirely blank completed agent message", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-msg-blank"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("msg_blank"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg_blank",
            text: "   \n",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.payload.itemType, "assistant_message");
      assert.equal(firstEvent.value.payload.detail, undefined);
    }),
  );

  it.effect("maps image generation items without conflating them with image views", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-image-generation-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("image-generation-1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "provider-thread-1",
          turnId: "turn-1",
          item: {
            type: "imageGeneration",
            id: "image-generation-1",
            status: "completed",
            result: "base64-result-is-not-used-as-the-visible-detail",
            revisedPrompt: "A precise technical diagram",
            savedPath: "/tmp/image-generation-1.png",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.payload.itemType, "image_generation");
      assert.equal(firstEvent.value.payload.title, "Image generation");
      assert.equal(firstEvent.value.payload.detail, "A precise technical diagram");
    }),
  );

  it.effect("maps Codex hook lifecycle into canonical hook events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-hook-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "hook/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("hook-1"),
        payload: {
          threadId: "provider-thread-1",
          turnId: "turn-1",
          run: {
            id: "hook-1",
            eventName: "postToolUse",
            scope: "turn",
            source: "project",
            sourcePath: "/tmp/hooks.json",
            handlerType: "command",
            executionMode: "sync",
            status: "failed",
            statusMessage: "Hook rejected the output",
            startedAt: 1_778_000_000,
            completedAt: 1_778_000_001,
            durationMs: 1_000,
            displayOrder: 0,
            entries: [{ kind: "error", text: "Validation failed" }],
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "hook.completed") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.hookId, "hook-1");
      assert.equal(firstEvent.value.payload.outcome, "error");
      assert.equal(
        firstEvent.value.payload.output,
        "Hook rejected the output\nerror: Validation failed",
      );
    }),
  );

  it.effect("maps automatic approval review lifecycle into canonical task activity", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-approval-review-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/autoApprovalReview/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("review-1"),
        payload: {
          threadId: "provider-thread-1",
          turnId: "turn-1",
          reviewId: "review-1",
          targetItemId: "command-1",
          startedAtMs: 1_778_000_000_000,
          completedAtMs: 1_778_000_001_000,
          decisionSource: "agent",
          review: {
            status: "denied",
            riskLevel: "high",
            userAuthorization: "low",
            rationale: "The command exceeds the current authorization level.",
          },
          action: {
            type: "command",
            source: "shell",
            command: "dangerous-command",
            cwd: "/tmp",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "task.completed") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.taskId, "codex-auto-approval-review:review-1");
      assert.equal(firstEvent.value.payload.status, "failed");
      assert.equal(
        firstEvent.value.payload.summary,
        "The command exceeds the current authorization level.",
      );
    }),
  );

  it.effect("keeps Codex guardian warnings visible as recoverable work-log warnings", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-guardian-warning"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "guardianWarning",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "provider-thread-1",
          message: "Automatic approval review denied the requested action.",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(
        firstEvent.value.payload.message,
        "Automatic approval review denied the requested action.",
      );
    }),
  );

  it.effect("maps Codex multi-agent-v2 activity into the parent work log", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-subagent-activity"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-parent"),
        itemId: asItemId("subagent-activity-1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "provider-thread-1",
          turnId: "turn-parent",
          item: {
            type: "subAgentActivity",
            id: "subagent-activity-1",
            kind: "started",
            agentThreadId: "provider-thread-child",
            agentPath: "workers/audit",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-parent");
      assert.equal(firstEvent.value.payload.itemType, "collab_agent_tool_call");
      assert.equal(firstEvent.value.payload.title, "Subagent task");
      assert.equal(firstEvent.value.payload.detail, "Started workers/audit");
    }),
  );

  it.effect("bounds large turn diff updates before they enter the canonical runtime stream", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      const largeDiff = `diff --git a/file.txt b/file.txt\n${"+".repeat(12_000)}`;

      yield* runtime.emit({
        id: asEventId("evt-turn-diff-large"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "turn/diff/updated",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "provider-thread-1",
          turnId: "turn-1",
          diff: largeDiff,
        },
      });

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "turn.diff.updated");
      if (firstEvent.value.type !== "turn.diff.updated") {
        return;
      }
      assert.equal(firstEvent.value.payload.unifiedDiff.length, 4_096);
      assert.notEqual(firstEvent.value.payload.unifiedDiff, largeDiff);

      const rawPayload = firstEvent.value.raw?.payload as Record<string, unknown> | undefined;
      assert.ok(rawPayload);
      assert.equal(rawPayload.diffCharLength, largeDiff.length);
      assert.equal(rawPayload.diffTruncated, true);
      assert.equal(
        rawPayload.diffSha256,
        crypto.createHash("sha256").update(largeDiff, "utf8").digest("hex"),
      );
      assert.equal(typeof rawPayload.diffPreview, "string");
      assert.equal((rawPayload.diffPreview as string).length, 4_096);
      assert.equal(Object.hasOwn(rawPayload, "diff"), false);
    }),
  );

  it.effect(
    "maps aggregate child continuation into explicit reopen and terminal lifecycle events",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        yield* runtime.emit({
          id: asEventId("evt-aggregate-reopened"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-07-14T00:00:01.000Z",
          method: "codex.aggregateTurn/reopened",
          message: "Live child work resumed.",
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-1"),
          payload: { recoveredAt: "2026-07-14T00:00:01.000Z" },
        } satisfies ProviderEvent);
        yield* runtime.emit({
          id: asEventId("evt-aggregate-completed"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-07-14T00:00:02.000Z",
          method: "codex.aggregateTurn/completed",
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-1"),
          payload: { state: "completed" },
        } satisfies ProviderEvent);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.deepStrictEqual(
          runtimeEvents.map((event) => event.type),
          ["turn.started", "runtime.warning", "turn.completed"],
        );
        assert.notEqual(runtimeEvents[0]?.eventId, runtimeEvents[1]?.eventId);
        assert.equal(runtimeEvents[0]?.raw?.method, "codex.aggregateTurn/reopened");
        assert.equal(runtimeEvents[2]?.raw?.method, "codex.aggregateTurn/completed");
      }),
  );

  it.effect("maps the final Codex notification burst through the canonical bridge", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* runtime.emit({
        id: asEventId("evt-final-rate-limits"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "account/rateLimits/updated",
        threadId: asThreadId("thread-1"),
        payload: {
          rateLimits: {
            limitId: "codex",
            limitName: null,
            primary: {
              usedPercent: 18,
              windowDurationMins: 300,
              resetsAt: 1_781_219_828,
            },
            secondary: {
              usedPercent: 7,
              windowDurationMins: 10_080,
              resetsAt: 1_781_776_130,
            },
            credits: null,
            individualLimit: null,
            planType: "pro",
            rateLimitReachedType: null,
          },
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-final-thread-idle"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/status/changed",
        threadId: asThreadId("thread-1"),
        payload: {
          threadId: "provider-thread-1",
          status: { type: "idle" },
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-final-turn-completed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "turn/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "provider-thread-1",
          turn: {
            id: "turn-1",
            items: [],
            itemsView: "notLoaded",
            status: "completed",
            error: null,
            startedAt: 1_781_212_032,
            completedAt: 1_781_212_040,
            durationMs: 7_502,
          },
        },
      } satisfies ProviderEvent);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepStrictEqual(
        runtimeEvents.map((event) => event.type),
        ["account.rate-limits.updated", "thread.state.changed", "turn.completed"],
      );
      assert.deepStrictEqual(
        runtimeEvents.map((event) => event.eventId),
        [
          asEventId("evt-final-rate-limits"),
          asEventId("evt-final-thread-idle"),
          asEventId("evt-final-turn-completed"),
        ],
      );
    }),
  );

  it.effect("maps completed plan items to canonical proposed-plan completion events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-plan-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("plan_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "plan",
            id: "plan_1",
            text: "## Final plan\n\n- one\n- two",
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "turn.proposed.completed");
      if (firstEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.planMarkdown, "## Final plan\n\n- one\n- two");
    }),
  );

  it.effect("maps plan deltas to canonical proposed-plan delta events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-plan-delta"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/plan/delta",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("plan_1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "plan_1",
          delta: "## Final plan",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "turn.proposed.delta");
      if (firstEvent.value.type !== "turn.proposed.delta") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.delta, "## Final plan");
    }),
  );

  it.effect("maps session/closed lifecycle events to canonical session.exited runtime events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-session-closed"),
        kind: "session",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "session/closed",
        message: "Session stopped",
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "session.exited");
      if (firstEvent.value.type !== "session.exited") {
        return;
      }
      assert.equal(firstEvent.value.threadId, "thread-1");
      assert.equal(firstEvent.value.payload.reason, "Session stopped");
    }),
  );

  it.effect("retires the active session when the Codex runtime exits", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-session-exited"),
        kind: "session",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "session/exited",
        message: "Codex App Server exited with code 1.",
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);
      yield* Effect.yieldNow;

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "session.exited");
      assert.equal(yield* adapter.hasSession(asThreadId("thread-1")), false);
      assert.equal(runtime.closeImpl.mock.calls.length, 1);
    }),
  );

  it.effect("maps retryable Codex error notifications to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-retryable-error"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "Reconnecting... 2/5",
          },
          willRetry: true,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.message, "Reconnecting... 2/5");
    }),
  );

  for (const isChild of [false, true]) {
    it.effect(`preserves safety findings without transport retries (child=${isChild})`, () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
        yield* runtime.emit({
          id: asEventId("evt-safety-block"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: isChild ? "codex.subagent/error" : "error",
          payload: {
            threadId: "provider-thread-1",
            turnId: "turn-1",
            error: {
              message: "Blocked by provider safety systems.",
              codexErrorInfo: "misalignmentPolicyViolation",
              additionalDetails: null,
              misalignment: {
                detailedExplanation: "A private document may have been sent to another service.",
                steer: { message: "Do not execute this fixture instruction." },
                reviewTarget: "opaque-review-token",
              },
            },
            willRetry: true,
          },
        } satisfies ProviderEvent);
        const first = yield* Fiber.join(firstEventFiber);
        assert.equal(first._tag, "Some");
        if (first._tag !== "Some") return;
        assert.equal(first.value.type, isChild ? "runtime.warning" : "runtime.error");
        if (first.value.type !== "runtime.warning" && first.value.type !== "runtime.error") return;
        assert.match(first.value.payload.message, /Review this thread's safety finding/);
        assert.doesNotMatch(first.value.payload.message, /A private document may have been sent/);
        assert.doesNotMatch(
          JSON.stringify(first.value.payload),
          /fixture instruction|opaque-review-token/,
        );
        assert.match(
          JSON.stringify(first.value.payload.detail),
          /A private document may have been sent/,
        );
        assert.equal((first.value.payload.detail as { willRetry: boolean }).willRetry, false);
      }),
    );
  }

  it.effect("retains safety findings when only turn completion supplies the error", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* runtime.emit({
        id: asEventId("evt-completed-safety-block"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "turn/completed",
        payload: {
          threadId: "provider-thread-1",
          turn: {
            id: "turn-1",
            items: [],
            itemsView: "notLoaded",
            status: "failed",
            error: {
              message: "Blocked by provider safety systems.",
              codexErrorInfo: "misalignmentPolicyViolation",
              additionalDetails: null,
              misalignment: {
                detailedExplanation: "A private document may have been sent to another service.",
              },
            },
            startedAt: 1_781_212_032,
            completedAt: 1_781_212_040,
            durationMs: 7_502,
          },
        },
      } satisfies ProviderEvent);
      const first = yield* Fiber.join(firstEventFiber);
      assert.equal(first._tag, "Some");
      if (first._tag !== "Some" || first.value.type !== "turn.completed")
        assert.fail("Expected turn completion");
      assert.equal(first.value.payload.state, "failed");
      assert.match(first.value.payload.errorMessage ?? "", /Review this thread's safety finding/);
      assert.doesNotMatch(
        first.value.payload.errorMessage ?? "",
        /A private document may have been sent/,
      );
      assert.match(
        JSON.stringify(first.value.raw?.payload),
        /A private document may have been sent/,
      );
    }),
  );

  it.effect("maps terminal Codex subagent errors to work-log warnings", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-subagent-capacity-error"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.subagent/error",
        turnId: asTurnId("turn-parent"),
        payload: {
          threadId: "provider-child-thread",
          turnId: "provider-child-turn",
          error: {
            message: "Selected model is at capacity. Please try a different model.",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: null,
          },
          willRetry: false,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-parent");
      assert.equal(
        firstEvent.value.payload.message,
        "Selected model is at capacity. Please try a different model.",
      );
    }),
  );

  it.effect("maps Codex warning notifications to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-warning"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "warning",
        turnId: asTurnId("turn-1"),
        payload: {
          message: "Codex runtime is retrying a transient provider transport failure.",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(
        firstEvent.value.payload.message,
        "Codex runtime is retrying a transient provider transport failure.",
      );
    }),
  );

  it.effect("maps process stderr notifications to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-process-stderr"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        turnId: asTurnId("turn-1"),
        message: "The filename or extension is too long. (os error 206)",
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(
        firstEvent.value.payload.message,
        "The filename or extension is too long. (os error 206)",
      );
    }),
  );

  it.effect("maps Codex turn-start event starvation diagnostics to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-turn-start-no-event"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.turnStart/noRuntimeEventYet",
        turnId: asTurnId("turn-1"),
        message: "Codex app-server accepted turn/start but has not emitted a turn event yet.",
        payload: {
          providerThreadId: "provider-thread-1",
          ackLatencyMs: 4,
          firstNotificationMethod: null,
          firstTurnEventMethod: null,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(
        firstEvent.value.payload.message,
        "Codex app-server accepted turn/start but has not emitted a turn event yet.",
      );
      assert.deepEqual(firstEvent.value.payload.detail, {
        providerThreadId: "provider-thread-1",
        ackLatencyMs: 4,
        firstNotificationMethod: null,
        firstTurnEventMethod: null,
      });
    }),
  );

  it.effect("maps Codex active-turn snapshot polling diagnostics to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-turn-still-in-progress"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.turnProgress/stillInProgressAfterSnapshotPolling",
        turnId: asTurnId("turn-1"),
        message:
          "Codex still reports the active turn as in progress after delayed snapshot polling.",
        payload: {
          providerThreadId: "provider-thread-1",
          reason: "turn-steer-follow-up",
          elapsedDelay: "300 seconds",
          threadStatus: "active",
          itemCount: 4,
          itemSummary: {
            agentMessageCount: 1,
            commandExecutionInProgressCount: 0,
            commandExecutionTerminalCount: 1,
            collabAgentInProgressCount: 0,
            dynamicToolInProgressCount: 0,
            mcpToolInProgressCount: 0,
            lastItemId: "message-1",
            lastItemStatus: null,
            lastItemType: "agentMessage",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(
        firstEvent.value.payload.message,
        "Codex still reports the active turn as in progress after delayed snapshot polling.",
      );
      assert.deepEqual(firstEvent.value.payload.detail, {
        providerThreadId: "provider-thread-1",
        reason: "turn-steer-follow-up",
        elapsedDelay: "300 seconds",
        threadStatus: "active",
        itemCount: 4,
        itemSummary: {
          agentMessageCount: 1,
          commandExecutionInProgressCount: 0,
          commandExecutionTerminalCount: 1,
          collabAgentInProgressCount: 0,
          dynamicToolInProgressCount: 0,
          mcpToolInProgressCount: 0,
          lastItemId: "message-1",
          lastItemStatus: null,
          lastItemType: "agentMessage",
        },
      });
    }),
  );

  it.effect("maps Codex turn-start acceptance diagnostics to task progress", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-turn-start-accepted"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.turnStart/accepted",
        turnId: asTurnId("turn-1"),
        message: "Codex app-server accepted turn/start.",
        payload: {
          providerThreadId: "provider-thread-1",
          ackLatencyMs: 4,
          semantics:
            "turn/start is an acknowledgement; turn/started must arrive later from the app-server listener.",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "task.progress");
      if (firstEvent.value.type !== "task.progress") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.taskId, "codex-turn-start:turn-1");
      assert.equal(firstEvent.value.payload.description, "Codex app-server accepted turn/start.");
      assert.deepEqual(firstEvent.value.payload.usage, {
        providerThreadId: "provider-thread-1",
        ackLatencyMs: 4,
        semantics:
          "turn/start is an acknowledgement; turn/started must arrive later from the app-server listener.",
      });
    }),
  );

  it.effect("maps Codex turn-steer acceptance diagnostics to task progress", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-turn-steer-accepted"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.turnSteer/accepted",
        turnId: asTurnId("turn-1"),
        message: "Codex app-server accepted turn/steer.",
        payload: {
          providerThreadId: "provider-thread-1",
          expectedTurnId: "turn-1",
          ackLatencyMs: 3,
          semantics:
            "turn/steer appends input to the active turn and does not emit a new turn/started notification.",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "task.progress");
      if (firstEvent.value.type !== "task.progress") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.taskId, "codex-turn-steer:turn-1");
      assert.equal(firstEvent.value.payload.description, "Codex app-server accepted turn/steer.");
      assert.deepEqual(firstEvent.value.payload.usage, {
        providerThreadId: "provider-thread-1",
        expectedTurnId: "turn-1",
        ackLatencyMs: 3,
        semantics:
          "turn/steer appends input to the active turn and does not emit a new turn/started notification.",
      });
    }),
  );

  it.effect("maps slow Codex turn-steer processing diagnostics to runtime warnings", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-turn-steer-waiting"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.turnSteer/noProviderItemYet",
        turnId: asTurnId("turn-1"),
        message:
          "Codex app-server accepted turn/steer but has not emitted the steer user message yet.",
        payload: {
          steerId: "steer-1",
          providerThreadId: "provider-thread-1",
          elapsedDelay: "60 seconds",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(
        firstEvent.value.payload.message,
        "Codex app-server accepted turn/steer but has not emitted the steer user message yet.",
      );
      assert.deepEqual(firstEvent.value.payload.detail, {
        steerId: "steer-1",
        providerThreadId: "provider-thread-1",
        elapsedDelay: "60 seconds",
      });
    }),
  );

  it.effect("maps Codex turn-steer processing-start diagnostics to task progress", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-turn-steer-processing"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.turnSteer/processingStarted",
        turnId: asTurnId("turn-1"),
        message: "Codex app-server began processing turn/steer.",
        payload: {
          steerId: "steer-1",
          providerThreadId: "provider-thread-1",
          ackToProviderItemMs: 167_000,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "task.progress");
      if (firstEvent.value.type !== "task.progress") {
        return;
      }
      assert.equal(firstEvent.value.payload.taskId, "codex-turn-steer-processing:turn-1");
      assert.equal(
        firstEvent.value.payload.description,
        "Codex app-server began processing turn/steer.",
      );
      assert.deepEqual(firstEvent.value.payload.usage, {
        steerId: "steer-1",
        providerThreadId: "provider-thread-1",
        ackToProviderItemMs: 167_000,
      });
    }),
  );

  it.effect("maps Codex turn-steer active-turn mismatch retry diagnostics to task progress", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-turn-steer-retry"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "codex.turnSteer/retryAfterActiveTurnMismatch",
        turnId: asTurnId("turn-new"),
        message:
          "Codex app-server reported a newer active turn; Club Code retried turn/steer with that turn id.",
        payload: {
          providerThreadId: "provider-thread-1",
          requestedExpectedTurnId: "turn-old",
          actualTurnId: "turn-new",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "task.progress");
      if (firstEvent.value.type !== "task.progress") {
        return;
      }
      assert.equal(firstEvent.value.payload.taskId, "codex-turn-steer-retry:turn-new");
      assert.equal(
        firstEvent.value.payload.description,
        "Codex app-server reported a newer active turn; Club Code retried turn/steer with that turn id.",
      );
      assert.deepEqual(firstEvent.value.payload.usage, {
        providerThreadId: "provider-thread-1",
        requestedExpectedTurnId: "turn-old",
        actualTurnId: "turn-new",
      });
    }),
  );

  it.effect("maps realtime started notifications with upstream realtime session ids", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-realtime-started"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/realtime/started",
        payload: {
          threadId: "thread-1",
          realtimeSessionId: "realtime-session-1",
          version: "v2",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "thread.realtime.started");
      if (firstEvent.value.type !== "thread.realtime.started") {
        return;
      }
      assert.equal(firstEvent.value.threadId, "thread-1");
      assert.equal(firstEvent.value.payload.realtimeSessionId, "realtime-session-1");
    }),
  );

  it.effect("drops duplicate websocket stderr diagnostics but keeps generic stderr warnings", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-process-stderr-websocket"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        turnId: asTurnId("turn-1"),
        message:
          "2026-03-31T18:14:06.833399Z ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 503 Service Unavailable, url: wss://chatgpt.com/backend-api/codex/responses",
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-process-stderr-generic"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.001Z",
        method: "process/stderr",
        turnId: asTurnId("turn-1"),
        message: "warning: normal stderr diagnostic",
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.message, "warning: normal stderr diagnostic");
    }),
  );

  it.effect("preserves request type when mapping serverRequest/resolved", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-request-resolved"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "serverRequest/resolved",
        requestKind: "command",
        requestId: ApprovalRequestId.make("req-1"),
        payload: {
          threadId: "thread-1",
          requestId: "req-1",
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "request.resolved");
      if (firstEvent.value.type !== "request.resolved") {
        return;
      }
      assert.equal(firstEvent.value.payload.requestType, "command_execution_approval");
    }),
  );

  it.effect("preserves file-read request type when mapping serverRequest/resolved", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-file-read-request-resolved"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "serverRequest/resolved",
        requestKind: "file-read",
        requestId: ApprovalRequestId.make("req-file-read-1"),
        payload: {
          threadId: "thread-1",
          requestId: "req-file-read-1",
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "request.resolved");
      if (firstEvent.value.type !== "request.resolved") {
        return;
      }
      assert.equal(firstEvent.value.payload.requestType, "file_read_approval");
    }),
  );

  it.effect("preserves explicit empty multi-select user-input answers", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-user-input-empty"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/tool/requestUserInput/answered",
        payload: {
          answers: {
            scope: {
              answers: [],
            },
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "user-input.resolved");
      if (firstEvent.value.type !== "user-input.resolved") {
        return;
      }
      assert.deepEqual(firstEvent.value.payload.answers, {
        scope: [],
      });
    }),
  );

  it.effect("maps windowsSandbox/setupCompleted to session state and warning on failure", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
        Effect.forkChild,
      );

      const event: ProviderEvent = {
        id: asEventId("evt-windows-sandbox-failed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "windowsSandbox/setupCompleted",
        message: "Sandbox setup failed",
        payload: {
          mode: "unelevated",
          success: false,
          error: "unsupported environment",
        },
      };

      yield* runtime.emit(event);
      const events = Array.from(yield* Fiber.join(eventsFiber));

      assert.equal(events.length, 2);

      const firstEvent = events[0];
      const secondEvent = events[1];

      assert.equal(firstEvent?.type, "session.state.changed");
      if (firstEvent?.type === "session.state.changed") {
        assert.equal(firstEvent.payload.state, "error");
        assert.equal(firstEvent.payload.reason, "Sandbox setup failed");
      }

      assert.equal(secondEvent?.type, "runtime.warning");
      if (secondEvent?.type === "runtime.warning") {
        assert.equal(secondEvent.payload.message, "Sandbox setup failed");
      }
    }),
  );

  it.effect(
    "maps requestUserInput requests and answered notifications to canonical user-input events",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
          Effect.forkChild,
        );

        yield* runtime.emit({
          id: asEventId("evt-user-input-requested"),
          kind: "request",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "item/tool/requestUserInput",
          requestId: ApprovalRequestId.make("req-user-input-1"),
          payload: {
            itemId: "item-user-input-1",
            threadId: "thread-1",
            turnId: "turn-1",
            questions: [
              {
                id: "sandbox_mode",
                header: "Sandbox",
                question: "Which mode should be used?",
                options: [
                  {
                    label: "workspace-write",
                    description: "Allow workspace writes only",
                  },
                ],
              },
            ],
          },
        } satisfies ProviderEvent);
        yield* runtime.emit({
          id: asEventId("evt-user-input-resolved"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "item/tool/requestUserInput/answered",
          requestId: ApprovalRequestId.make("req-user-input-1"),
          payload: {
            answers: {
              sandbox_mode: {
                answers: ["workspace-write"],
              },
            },
          },
        } satisfies ProviderEvent);

        const events = Array.from(yield* Fiber.join(eventsFiber));
        assert.equal(events[0]?.type, "user-input.requested");
        if (events[0]?.type === "user-input.requested") {
          assert.equal(events[0].requestId, "req-user-input-1");
          assert.equal(events[0].payload.questions[0]?.id, "sandbox_mode");
          assert.equal(events[0].payload.questions[0]?.multiSelect, false);
        }

        assert.equal(events[1]?.type, "user-input.resolved");
        if (events[1]?.type === "user-input.resolved") {
          assert.equal(events[1].requestId, "req-user-input-1");
          assert.deepEqual(events[1].payload.answers, {
            sandbox_mode: "workspace-write",
          });
        }
      }),
  );

  it.effect("maps current nonblocking requestUserInput requests", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-user-input-nonblocking"),
        kind: "request",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/tool/requestUserInput",
        requestId: ApprovalRequestId.make("req-user-input-nonblocking"),
        payload: {
          itemId: "item-user-input-nonblocking",
          threadId: "thread-1",
          turnId: "turn-1",
          isBlocking: false,
          questions: [
            {
              id: "next_step",
              header: "Next step",
              question: "Continue with the suggested action?",
              options: [
                {
                  label: "Continue",
                  description: "Proceed with the suggested action.",
                },
              ],
            },
          ],
        },
      } satisfies ProviderEvent);

      const event = Option.getOrUndefined(yield* Fiber.join(eventFiber));
      assert.equal(event?.type, "user-input.requested");
      if (event?.type === "user-input.requested") {
        assert.equal(event.requestId, "req-user-input-nonblocking");
        assert.equal(event.payload.questions[0]?.id, "next_step");
      }
    }),
  );

  it.effect("unwraps Codex token usage payloads for context window events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-codex-thread-token-usage-updated"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/tokenUsage/updated",
        responseGenerationMs: 600,
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: {
            total: {
              inputTokens: 11_833,
              cachedInputTokens: 3456,
              cacheWriteInputTokens: 77,
              outputTokens: 6,
              reasoningOutputTokens: 0,
              totalTokens: 11_839,
            },
            last: {
              inputTokens: 120,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 12,
              outputTokens: 6,
              reasoningOutputTokens: 0,
              totalTokens: 126,
            },
            modelContextWindow: 190_000,
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "thread.token-usage.updated");
      if (firstEvent.value.type !== "thread.token-usage.updated") {
        return;
      }

      assert.deepEqual(firstEvent.value.payload.usage, {
        usedTokens: 126,
        totalProcessedTokens: 11_839,
        totalOutputTokens: 6,
        totalInputTokens: 11_833,
        totalCachedInputTokens: 3_456,
        totalReasoningOutputTokens: 0,
        maxTokens: 190_000,
        inputTokens: 120,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 12,
        totalCacheWriteInputTokens: 77,
        outputTokens: 6,
        reasoningOutputTokens: 0,
        lastUsedTokens: 126,
        lastInputTokens: 120,
        lastCachedInputTokens: 0,
        lastCacheWriteInputTokens: 12,
        lastOutputTokens: 6,
        lastReasoningOutputTokens: 0,
        compactsAutomatically: true,
        autoCompactTokenLimit: 180_000,
        responseGeneration: { outputTokens: 6, durationMs: 600 },
      });
    }),
  );

  it.effect("bridges anonymous Codex accounting separately from context-window usage", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
        Effect.forkChild,
      );
      for (const role of ["primary", "child"] as const) {
        yield* runtime.emit({
          id: asEventId(`accounting-${role}`),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "cafecode/usageAccounting",
          payload: {
            role,
            scopeId:
              role === "primary"
                ? "126b9029-0919-4892-bfe7-320f8e546be5"
                : "4e1bd0c1-3fe4-4a0d-a9a9-f93f2f189c13",
            revision: 1,
            models: [
              {
                model: "gpt-6.2-sol",
                inputTokens: 200,
                cachedInputTokens: 70,
                cacheWriteInputTokens: 20,
                outputTokens: 50,
                reasoningOutputTokens: 30,
              },
            ],
            completeness: "partial",
          },
        });
      }
      const events = yield* Fiber.join(eventsFiber);
      assert.deepEqual(
        events.map(({ type }) => type),
        ["thread.usage-accounting.updated", "thread.usage-accounting.updated"],
      );
      for (const [i, event] of events.entries()) {
        if (event.type !== "thread.usage-accounting.updated") continue;
        assert.equal(event.payload.role, i === 0 ? "primary" : "child");
        assert.deepEqual(event.raw?.payload, { kind: "usage-accounting" });
      }
    }),
  );

  it.effect("maps Codex MCP startup status updates to visible work-log diagnostics", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 3)).pipe(
        Effect.forkChild,
      );

      yield* runtime.emit({
        id: asEventId("evt-mcp-starting"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "mcpServer/startupStatus/updated",
        payload: {
          name: "github",
          status: "starting",
          threadId: "provider-thread-1",
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-mcp-failed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.001Z",
        method: "mcpServer/startupStatus/updated",
        payload: {
          name: "github",
          status: "failed",
          error: "OAuth token expired.",
          failureReason: "reauthenticationRequired",
          threadId: "provider-thread-1",
        },
      } satisfies ProviderEvent);

      const events = Array.from(yield* Fiber.join(eventsFiber));

      assert.equal(events[0]?.type, "task.progress");
      if (events[0]?.type === "task.progress") {
        assert.equal(events[0].payload.description, "Codex MCP server 'github' is starting.");
      }

      assert.equal(events[1]?.type, "task.progress");
      if (events[1]?.type === "task.progress") {
        assert.equal(events[1].payload.description, "Codex MCP server 'github' failed to start.");
      }

      assert.equal(events[2]?.type, "runtime.warning");
      if (events[2]?.type === "runtime.warning") {
        assert.equal(events[2].payload.message, "OAuth token expired.");
        assert.deepEqual(events[2].payload.detail, {
          name: "github",
          status: "failed",
          providerThreadId: "provider-thread-1",
          failureReason: "reauthenticationRequired",
          error: "OAuth token expired.",
        });
      }
    }),
  );

  it.effect("maps Codex MCP OAuth completion thread metadata", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 1)).pipe(
        Effect.forkChild,
      );

      yield* runtime.emit({
        id: asEventId("evt-mcp-oauth-completed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "mcpServer/oauthLogin/completed",
        payload: {
          name: "github",
          success: false,
          error: "OAuth token expired.",
          threadId: "provider-thread-1",
        },
      } satisfies ProviderEvent);

      const events = Array.from(yield* Fiber.join(eventsFiber));

      assert.equal(events[0]?.type, "mcp.oauth.completed");
      if (events[0]?.type === "mcp.oauth.completed") {
        assert.deepEqual(events[0].payload, {
          success: false,
          name: "github",
          providerThreadId: "provider-thread-1",
          error: "OAuth token expired.",
        });
      }
    }),
  );

  it.effect("drops ignored Codex notifications and still delivers the next visible event", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const ignoredEvents = [
        {
          id: asEventId("evt-codex-gateway-login"),
          kind: "notification" as const,
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "account/gatewayOAuth/changed",
          payload: {
            providerId: "private-gateway-account",
            status: "inProgress",
            authUrl: "https://example.invalid/login?secret=private-token",
            error: "private-gateway-error",
          },
        },
        {
          id: asEventId("evt-codex-model-safety-buffering"),
          kind: "notification" as const,
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "model/safetyBuffering/updated",
          payload: {
            threadId: "provider-thread-1",
            turnId: "turn-1",
            model: "gpt-5.5-codex",
            useCases: ["cyber"],
            reasons: ["user_risk"],
            showBufferingUi: true,
            fasterModel: "gpt-5.3-codex",
          },
        },
        {
          id: asEventId("evt-codex-turn-moderation-metadata"),
          kind: "notification" as const,
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "turn/moderationMetadata",
          payload: {
            threadId: "thread-1",
            turnId: "turn-1",
            metadata: { moderation: "provider-private" },
          },
        },
        {
          id: asEventId("evt-codex-thread-section-changed"),
          kind: "notification" as const,
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "thread/section/changed",
          payload: {
            threadId: "provider-thread-1",
            sectionId: "provider-section-1",
          },
        },
        ...[
          "codex_core_plugins::manifest: ignoring interface.defaultPrompt[0]: prompt must be at most 128 characters path=/tmp/plugin.json",
          "codex_core_skills::loader: ignoring interface.icon_small: icon path with '..' must resolve under plugin assets/",
          "codex_core_skills::loader: ignoring interface.icon_large: icon path with '..' must resolve under plugin assets/",
        ].map((message, index) => ({
          id: asEventId(`evt-codex-ignored-metadata-${index}`),
          kind: "notification" as const,
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "process/stderr",
          message,
        })),
      ] satisfies ReadonlyArray<ProviderEvent>;

      for (const event of ignoredEvents) {
        yield* runtime.emit(event);
      }
      yield* runtime.emit({
        id: asEventId("evt-warning-after-safety-buffering"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: "2026-01-01T00:00:00.001Z",
        method: "warning",
        payload: {
          message: "visible warning",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.payload.message, "visible warning");
    }),
  );
});

it.effect(
  "keeps Codex HTTP fallback scoped to the live app-server when WebSockets are opted in",
  () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafecode-codex-transport-policy-"));
      const policyPath = path.join(tempDir, "userdata", "codex-transport-policy.json");
      let scope1Closed = false;
      let scope2Closed = false;

      const makeLayer = (runtimeFactory: ReturnType<typeof makeRuntimeFactory>) =>
        Layer.effect(
          CodexAdapter,
          Effect.gen(function* () {
            const codexConfig = decodeCodexSettings({});
            return yield* makeCodexAdapter(codexConfig, {
              environment: {
                CAFE_CODE_CODEX_RESPONSES_WEBSOCKETS: "1",
              },
              makeRuntime: runtimeFactory.factory,
            });
          }),
        ).pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), tempDir)),
          Layer.provideMerge(ServerSettingsService.layerTest()),
          Layer.provideMerge(providerSessionDirectoryTestLayer),
          Layer.provideMerge(NodeServices.layer),
        );

      const scope1 = yield* Scope.make("sequential");
      const scope2 = yield* Scope.make("sequential");
      try {
        const runtimeFactory1 = makeRuntimeFactory();
        const context1 = yield* Layer.buildWithScope(makeLayer(runtimeFactory1), scope1);
        const adapter1 = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context1));

        yield* adapter1.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-policy-1"),
          runtimeMode: "full-access",
        });
        assert.equal(runtimeFactory1.factory.mock.calls[0]?.[0].transportPolicy, undefined);

        const runtime1 = runtimeFactory1.lastRuntime;
        assert.ok(runtime1);

        const retryFiber = yield* Stream.runHead(adapter1.streamEvents).pipe(Effect.forkChild);
        yield* runtime1.emit({
          id: asEventId("evt-policy-retry"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-policy-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "error",
          turnId: asTurnId("turn-policy-1"),
          message: "Reconnecting... 5/5",
          payload: {
            error: {
              message: "Reconnecting... 5/5",
              additionalDetails:
                "stream disconnected before completion: websocket closed by server before response.completed",
            },
            willRetry: true,
          },
        } satisfies ProviderEvent);

        const retryWarning = yield* Fiber.join(retryFiber);
        assert.equal(retryWarning._tag, "Some");
        assert.equal(fs.existsSync(policyPath), false);

        const warningFiber = yield* Stream.runHead(adapter1.streamEvents).pipe(Effect.forkChild);
        yield* runtime1.emit({
          id: asEventId("evt-policy-warning"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-policy-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "warning",
          turnId: asTurnId("turn-policy-1"),
          payload: {
            message:
              "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: websocket closed by server before response.completed",
          },
        } satisfies ProviderEvent);

        const warning = yield* Fiber.join(warningFiber);
        assert.equal(warning._tag, "Some");
        assert.equal(fs.existsSync(policyPath), false);

        yield* Scope.close(scope1, Exit.void);
        scope1Closed = true;

        const runtimeFactory2 = makeRuntimeFactory();
        const context2 = yield* Layer.buildWithScope(makeLayer(runtimeFactory2), scope2);
        const adapter2 = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context2));

        yield* adapter2.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-policy-2"),
          runtimeMode: "full-access",
        });

        const launchOptions = runtimeFactory2.factory.mock.calls[0]?.[0];
        assert.equal(launchOptions?.transportPolicy, undefined);
      } finally {
        if (!scope1Closed) {
          yield* Scope.close(scope1, Exit.void).pipe(Effect.ignore);
        }
        if (!scope2Closed) {
          yield* Scope.close(scope2, Exit.void).pipe(Effect.ignore);
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
);

it.effect("can opt in to persisted Codex HTTP fallback retirement for diagnostics", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafecode-codex-transport-retire-"));
    const threadId = asThreadId("thread-policy-retire");
    const runtimeFactory = makeRuntimeFactory();
    const scope = yield* Scope.make("sequential");
    let scopeClosed = false;

    try {
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, {
            environment: {
              CAFE_CODE_CODEX_RESPONSES_WEBSOCKETS: "1",
              CAFE_CODE_PERSIST_CODEX_HTTP_FALLBACK: "1",
            },
            makeRuntime: runtimeFactory.factory,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), tempDir)),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const context = yield* Layer.buildWithScope(layer, scope);
      const adapter = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context));

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      assert.equal(runtimeFactory.factory.mock.calls[0]?.[0].transportPolicy, undefined);

      const runtime = runtimeFactory.lastRuntime;
      assert.ok(runtime);

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 2).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* runtime.emit({
        id: asEventId("evt-policy-retire-warning"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId,
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "warning",
        payload: {
          message:
            "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: websocket closed by server before response.completed",
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-policy-retire-completed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId: asTurnId("turn-policy-retire"),
        createdAt: "2026-01-01T00:00:01.000Z",
        method: "turn/completed",
        payload: {
          threadId: "provider-thread-policy-retire",
          turn: {
            id: "turn-policy-retire",
            items: [],
            status: "completed",
          },
        },
      } satisfies ProviderEvent);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.equal(runtimeEvents[0]?.type, "runtime.warning");
      assert.equal(runtimeEvents[1]?.type, "turn.completed");
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(runtime.closeImpl.mock.calls.length, 1);
      assert.equal(yield* adapter.hasSession(threadId), false);

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      assert.equal(
        runtimeFactory.factory.mock.calls[1]?.[0].transportPolicy?.responsesWebsockets,
        "disabled",
      );
    } finally {
      if (!scopeClosed) {
        yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
      }
      scopeClosed = true;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }),
);

const scopedLifecycleRuntimeFactory = makeScopedRuntimeFactory();
const scopedLifecycleLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: scopedLifecycleRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

scopedLifecycleLayer("CodexAdapterLive scoped lifecycle", (it) => {
  it.effect("closes the externally owned session scope on stopSession", () =>
    Effect.gen(function* () {
      scopedLifecycleRuntimeFactory.releasedThreadIds.length = 0;
      const adapter = yield* CodexAdapter;

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-stop"),
        runtimeMode: "full-access",
      });

      const runtime = scopedLifecycleRuntimeFactory.lastRuntime;
      assert.ok(runtime);

      yield* adapter.stopSession(asThreadId("thread-stop"));

      assert.equal(runtime.closeImpl.mock.calls.length, 1);
      assert.deepStrictEqual(scopedLifecycleRuntimeFactory.releasedThreadIds, [
        asThreadId("thread-stop"),
      ]);
      assert.equal(yield* adapter.hasSession(asThreadId("thread-stop")), false);
    }),
  );

  it.effect("retires the local app-server after a successful Codex interrupt", () =>
    Effect.gen(function* () {
      scopedLifecycleRuntimeFactory.releasedThreadIds.length = 0;
      const initialFactoryCallCount = scopedLifecycleRuntimeFactory.factory.mock.calls.length;
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-interrupt-retire");

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });

      const firstRuntime = scopedLifecycleRuntimeFactory.lastRuntime;
      assert.ok(firstRuntime);

      yield* adapter.interruptTurn(threadId, asTurnId("turn-active"));

      assert.deepStrictEqual(
        firstRuntime.interruptTurnImpl.mock.calls[0]?.[0],
        asTurnId("turn-active"),
      );
      assert.equal(firstRuntime.closeImpl.mock.calls.length, 1);
      assert.deepStrictEqual(scopedLifecycleRuntimeFactory.releasedThreadIds, [threadId]);
      assert.equal(yield* adapter.hasSession(threadId), false);

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });

      const secondRuntime = scopedLifecycleRuntimeFactory.lastRuntime;
      assert.ok(secondRuntime);
      assert.notEqual(secondRuntime, firstRuntime);
      assert.equal(
        scopedLifecycleRuntimeFactory.factory.mock.calls.length,
        initialFactoryCallCount + 2,
      );
    }),
  );

  it.effect.each([false, true])(
    "binds Stop during a pending turn/start to its acknowledgment (stale target=%s)",
    (staleTarget) =>
      Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const threadId = asThreadId("thread-interrupt-starting");
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const original = scopedLifecycleRuntimeFactory.lastRuntime;
        assert.ok(original);
        const started = Promise.withResolvers<void>();
        const ack = Promise.withResolvers<ProviderTurnStartResult>();
        original.sendTurnImpl.mockImplementationOnce(() => {
          started.resolve();
          return ack.promise;
        });
        const sending = yield* adapter
          .sendTurn({ threadId, input: "Original" })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        const stopping = yield* adapter
          .interruptTurn(threadId, staleTarget ? asTurnId("prior") : undefined)
          .pipe(Effect.exit, Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.equal(original.interruptTurnImpl.mock.calls.length, 0);
        assert.equal(stopping.pollUnsafe(), undefined);
        const turnId = asTurnId("accepted");
        ack.resolve({ threadId, turnId });
        yield* Fiber.join(sending);
        const result = yield* Fiber.join(stopping);
        assert.equal(Exit.isSuccess(result), !staleTarget);
        assert.equal(original.sendTurnImpl.mock.calls.length, 1);
        assert.equal(
          original.interruptTurnImpl.mock.calls[0]?.[0],
          staleTarget ? undefined : turnId,
        );
        assert.equal(original.closeImpl.mock.calls.length, staleTarget ? 0 : 1);
        if (staleTarget) yield* adapter.stopSession(threadId);
      }),
  );

  it.effect.each([false, true])(
    "processes the late Codex receipt only for the owning session (replacement=%s)",
    (replaceSession) =>
      Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const threadId = asThreadId("thread-interrupt-late");
        const runtimeMode = "full-access" as const;
        yield* adapter.startSession({ threadId, runtimeMode });
        const original = scopedLifecycleRuntimeFactory.lastRuntime;
        assert.ok(original);
        const turn = yield* adapter.sendTurn({ threadId, input: "Original turn" });
        const requestStarted = Promise.withResolvers<void>();
        const nativeReceipt = Promise.withResolvers<void>();
        const checkedOwnership = Promise.withResolvers<boolean>();
        const originalClosed = Promise.withResolvers<void>();
        original.interruptTurnImpl.mockImplementation(async (_turnId, ownsSession) => {
          requestStarted.resolve();
          await nativeReceipt.promise;
          checkedOwnership.resolve(ownsSession());
        });
        original.closeImpl.mockImplementation(async () => {
          originalClosed.resolve();
          return undefined;
        });

        const stop = () => adapter.interruptTurn(threadId, turn.turnId).pipe(Effect.flip);
        const first = yield* stop().pipe(Effect.forkChild);
        yield* Effect.promise(() => requestStarted.promise);
        yield* TestClock.adjust("10 seconds");
        const duplicate = yield* stop().pipe(Effect.forkChild);
        yield* TestClock.adjust("15 seconds");
        for (const error of [
          yield* Fiber.join(first),
          yield* Fiber.join(duplicate),
          yield* stop(),
        ]) {
          assert.ok(error instanceof ProviderAdapterRequestError);
          assert.equal(error.detail, "Stop confirmation pending");
        }
        assert.equal(original.interruptTurnImpl.mock.calls.length, 1);
        assert.equal(original.closeImpl.mock.calls.length, 0);
        const newInput = yield* adapter
          .sendTurn({ threadId, input: "New instructions" })
          .pipe(Effect.flip);
        assert.ok(newInput instanceof ProviderAdapterRequestError);
        assert.equal(newInput.detail, "Stop confirmation pending");
        assert.equal(original.sendTurnImpl.mock.calls.length, 1);

        if (replaceSession) yield* adapter.startSession({ threadId, runtimeMode });
        yield* TestClock.adjust("1 second");
        nativeReceipt.resolve();
        assert.equal(yield* Effect.promise(() => checkedOwnership.promise), !replaceSession);
        yield* Effect.promise(() => originalClosed.promise);
        assert.equal(original.closeImpl.mock.calls.length, 1);
        assert.equal(yield* adapter.hasSession(threadId), replaceSession);
        if (replaceSession) {
          const successor = scopedLifecycleRuntimeFactory.lastRuntime;
          assert.ok(successor);
          assert.notEqual(successor, original);
          assert.equal(successor.closeImpl.mock.calls.length, 0);
          yield* adapter.sendTurn({ threadId, input: "Successor turn" });
          yield* adapter.stopSession(threadId);
        }
      }),
  );
});

it.effect("serializes concurrent starts for the same Codex thread", () =>
  Effect.gen(function* () {
    const threadId = asThreadId("thread-concurrent-start");
    const firstStartEntered = yield* Deferred.make<void>();
    const releaseFirstStart = yield* Deferred.make<void>();
    const runtimes: Array<FakeCodexRuntime> = [];
    let activeStarts = 0;
    let maximumActiveStarts = 0;
    const runtimeFactory = vi.fn((runtimeOptions: CodexSessionRuntimeOptions) => {
      const runtime = new FakeCodexRuntime(runtimeOptions);
      const runtimeIndex = runtimes.length;
      runtimes.push(runtime);
      runtime.start = () =>
        Effect.gen(function* () {
          activeStarts += 1;
          maximumActiveStarts = Math.max(maximumActiveStarts, activeStarts);
          if (runtimeIndex === 0) {
            yield* Deferred.succeed(firstStartEntered, undefined);
            yield* Deferred.await(releaseFirstStart);
          }
          activeStarts -= 1;
          return yield* Effect.promise(() => runtime.startImpl());
        });
      return Effect.succeed(runtime);
    });
    const scope = yield* Scope.make("sequential");

    try {
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, { makeRuntime: runtimeFactory });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const context = yield* Layer.buildWithScope(layer, scope);
      const adapter = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context));
      const input = {
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access" as const,
      };

      const firstStart = yield* adapter.startSession(input).pipe(Effect.forkChild);
      yield* Deferred.await(firstStartEntered);
      const secondStart = yield* adapter.startSession(input).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      assert.equal(runtimeFactory.mock.calls.length, 1);
      assert.equal(maximumActiveStarts, 1);

      yield* Deferred.succeed(releaseFirstStart, undefined);
      yield* Fiber.join(firstStart);
      yield* Fiber.join(secondStart);

      assert.equal(runtimeFactory.mock.calls.length, 2);
      assert.equal(maximumActiveStarts, 1);
      assert.equal(runtimes[0]?.closeImpl.mock.calls.length, 1);
      assert.equal(yield* adapter.hasSession(threadId), true);
    } finally {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  }),
);

it.effect("does not let stopSession miss an in-flight Codex session start", () =>
  Effect.gen(function* () {
    const threadId = asThreadId("thread-stop-during-start");
    const startEntered = yield* Deferred.make<void>();
    const releaseStart = yield* Deferred.make<void>();
    let runtime: FakeCodexRuntime | undefined;
    const runtimeFactory = vi.fn((runtimeOptions: CodexSessionRuntimeOptions) => {
      runtime = new FakeCodexRuntime(runtimeOptions);
      runtime.start = () =>
        Deferred.succeed(startEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseStart)),
          Effect.andThen(Effect.promise(() => runtime!.startImpl())),
        );
      return Effect.succeed(runtime);
    });
    const scope = yield* Scope.make("sequential");

    try {
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, { makeRuntime: runtimeFactory });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const context = yield* Layer.buildWithScope(layer, scope);
      const adapter = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context));

      const starting = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(startEntered);
      const stopping = yield* adapter.stopSession(threadId).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      assert.ok(runtime);
      assert.equal(runtime.closeImpl.mock.calls.length, 0);

      yield* Deferred.succeed(releaseStart, undefined);
      yield* Fiber.join(starting);
      yield* Fiber.join(stopping);

      assert.equal(runtime.closeImpl.mock.calls.length, 1);
      assert.equal(yield* adapter.hasSession(threadId), false);
    } finally {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  }),
);

const scopedFailureRuntimeFactory = makeScopedRuntimeFactory({ failConstruction: true });
const scopedFailureLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: scopedFailureRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

scopedFailureLayer("CodexAdapterLive scoped startup failure", (it) => {
  it.effect("closes the externally owned session scope when startSession fails", () =>
    Effect.gen(function* () {
      scopedFailureRuntimeFactory.releasedThreadIds.length = 0;
      const adapter = yield* CodexAdapter;

      const result = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-fail"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(result.failure._tag, "ProviderAdapterProcessError");
      assert.deepStrictEqual(scopedFailureRuntimeFactory.releasedThreadIds, [
        asThreadId("thread-fail"),
      ]);
      assert.equal(yield* adapter.hasSession(asThreadId("thread-fail")), false);
    }),
  );
});

it.effect("flushes managed native logs when the adapter layer shuts down", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafecode-codex-adapter-native-log-"));
    const basePath = path.join(tempDir, "provider-native.ndjson");
    const runtimeFactory = makeRuntimeFactory();
    const scope = yield* Scope.make("sequential");
    let scopeClosed = false;

    try {
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, {
            makeRuntime: runtimeFactory.factory,
            nativeEventLogPath: basePath,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const context = yield* Layer.buildWithScope(layer, scope);
      const adapter = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context));

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        runtimeMode: "full-access",
      });

      const runtime = runtimeFactory.lastRuntime;
      assert.ok(runtime);

      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* runtime.emit({
        id: asEventId("evt-native-log-gateway-login"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "account/gatewayOAuth/changed",
        payload: {
          providerId: "native-log-secret-gateway-account",
          status: "inProgress",
          authUrl: "https://example.invalid/login?secret=native-log-secret-token",
          error: "native-log-secret-gateway-error",
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-native-log"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/settings/updated",
        payload: {
          threadId: "provider-thread-logger",
          threadSettings: {
            activePermissionProfile: null,
            approvalPolicy: "never",
            approvalsReviewer: "user",
            collaborationMode: {
              mode: "default",
              settings: {
                model: "gpt-5.4",
                reasoning_effort: "high",
                developer_instructions: "native-log-secret-instructions",
              },
            },
            cwd: "/native-log-secret-cwd",
            effort: "high",
            model: "gpt-5.4",
            modelProvider: "openai",
            personality: null,
            sandboxPolicy: {
              type: "workspaceWrite",
              writableRoots: ["/native-log-secret-root"],
            },
            serviceTier: null,
            summary: "auto",
          },
        },
      } satisfies ProviderEvent);
      yield* Fiber.join(firstEventFiber);

      yield* Scope.close(scope, Exit.void);
      scopeClosed = true;

      const threadLogPath = path.join(tempDir, "thread-logger.log");
      assert.equal(fs.existsSync(threadLogPath), true);
      const contents = fs.readFileSync(threadLogPath, "utf8");
      assert.match(contents, /NTIVE: .*"model":"gpt-5\.4"/);
      assert.doesNotMatch(contents, /account\/gatewayOAuth\/changed/);
      assert.doesNotMatch(contents, /native-log-secret/);
    } finally {
      if (!scopeClosed) {
        yield* Scope.close(scope, Exit.void);
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }),
);

it.effect("launches every Codex app-server with Responses WebSockets disabled by default", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafecode-codex-https-only-"));
    const runtimeFactory = makeRuntimeFactory();
    const scope = yield* Scope.make("sequential");
    let scopeClosed = false;

    try {
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, {
            environment: {},
            makeRuntime: runtimeFactory.factory,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), tempDir)),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const context = yield* Layer.buildWithScope(layer, scope);
      const adapter = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context));

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-https-only"),
        runtimeMode: "full-access",
      });

      const launchOptions = runtimeFactory.factory.mock.calls[0]?.[0];
      assert.equal(launchOptions?.transportPolicy?.responsesWebsockets, "disabled");
      assert.equal(launchOptions?.transportPolicy?.reason, "operator_policy_https_only");
      // No persisted fallback file is involved in the default policy.
      assert.equal(
        fs.existsSync(path.join(tempDir, "userdata", "codex-transport-policy.json")),
        false,
      );
    } finally {
      if (!scopeClosed) {
        scopeClosed = true;
        yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }),
);
