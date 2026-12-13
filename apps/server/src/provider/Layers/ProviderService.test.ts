// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  ProviderApprovalDecision,
  CodexThreadAttachmentsInput,
  CodexThreadAttachmentsResult,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderSteerTurnInput,
  ProviderTurnSteerResult,
  ProviderTurnStartResult,
} from "@cafecode/contracts";
import {
  ApprovalRequestId,
  EventId,
  GROK_API_DRIVER_KIND,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionStartInput,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import { it, assert, vi } from "@effect/vitest";
import { beforeEach } from "vitest";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  ProviderAdapterProcessError,
  ProviderAdapterPermissionModeChangePendingError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderUnsupportedError,
  ProviderValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  ProviderAdapterRegistry,
  type ProviderAdapterRegistryShape,
} from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import { hasLiveProviderRuntimeOwner } from "../providerRuntimeOwnerEvidence.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { reconcileStoppedRuntimeSessions } from "../../persistence/RuntimeSessionReconciliation.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import type { ProviderSessionRuntimeRepositoryError } from "../../persistence/Errors.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import { withTaskContinuityGuidance } from "../TaskContinuity.ts";

const defaultServerSettingsLayer = ServerSettingsService.layerTest();

const asRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeAgentInstanceId = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const TEST_DRIVER = ProviderDriverKind.make("testDriver");

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderDriverKind;
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function makeFakeCodexAdapter(provider: ProviderDriverKind = CODEX_DRIVER) {
  const sessions = new Map<ThreadId, ProviderSession>();
  let runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());

  const startSession = vi.fn(
    (input: ProviderSessionStartInput): Effect.Effect<ProviderSession, ProviderAdapterError> =>
      Effect.sync(() => {
        const now = "2026-01-01T00:00:00.000Z";
        const session: ProviderSession = {
          provider,
          ...(input.providerInstanceId !== undefined
            ? { providerInstanceId: input.providerInstanceId }
            : {}),
          status: "ready",
          runtimeMode: input.runtimeMode,
          threadId: input.threadId,
          resumeCursor: input.resumeCursor ?? {
            opaque: `resume-${String(input.threadId)}`,
          },
          cwd: input.cwd ?? process.cwd(),
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(session.threadId, session);
        return session;
      }),
  );

  const sendTurn = vi.fn(
    (
      input: ProviderSendTurnInput,
    ): Effect.Effect<ProviderTurnStartResult, ProviderAdapterError> => {
      if (!sessions.has(input.threadId)) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.threadId,
          }),
        );
      }

      return Effect.succeed({
        threadId: input.threadId,
        turnId: TurnId.make(`turn-${String(input.threadId)}`),
      });
    },
  );

  const steerTurn = vi.fn(
    (
      input: ProviderSteerTurnInput,
    ): Effect.Effect<ProviderTurnSteerResult, ProviderAdapterError> => {
      if (!sessions.has(input.threadId)) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.threadId,
          }),
        );
      }

      return Effect.succeed({
        threadId: input.threadId,
        turnId: input.expectedTurnId,
      });
    },
  );

  const interruptTurn = vi.fn(
    (_threadId: ThreadId, _turnId?: TurnId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.void,
  );

  const respondToRequest = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _decision: ProviderApprovalDecision,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const respondToUserInput = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _answers: Record<string, unknown>,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const stopSession = vi.fn(
    (threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.sync(() => {
        sessions.delete(threadId);
      }),
  );

  const listSessions = vi.fn(
    (): Effect.Effect<ReadonlyArray<ProviderSession>> =>
      Effect.sync(() => Array.from(sessions.values())),
  );

  const hasSession = vi.fn(
    (threadId: ThreadId): Effect.Effect<boolean> => Effect.succeed(sessions.has(threadId)),
  );

  const readThread = vi.fn(
    (
      threadId: ThreadId,
    ): Effect.Effect<
      {
        threadId: ThreadId;
        turns: ReadonlyArray<{ id: TurnId; items: readonly [] }>;
      },
      ProviderAdapterError
    > =>
      Effect.succeed({
        threadId,
        turns: [{ id: asTurnId("turn-1"), items: [] }],
      }),
  );

  const rollbackThread = vi.fn(
    (
      threadId: ThreadId,
      _numTurns: number,
    ): Effect.Effect<{ threadId: ThreadId; turns: readonly [] }, ProviderAdapterError> =>
      Effect.succeed({ threadId, turns: [] }),
  );

  const stopAll = vi.fn(
    (): Effect.Effect<void, ProviderAdapterError> =>
      Effect.sync(() => {
        sessions.clear();
      }),
  );

  const codexThreadAttachments = vi.fn(
    (
      _input: CodexThreadAttachmentsInput,
    ): Effect.Effect<CodexThreadAttachmentsResult, ProviderAdapterError> =>
      Effect.succeed({ data: [], nextCursor: null }),
  );
  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    codexThreadAttachments,
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
      liveSteer:
        provider === CODEX_DRIVER || provider === CLAUDE_AGENT_DRIVER ? "supported" : "unsupported",
    },
    startSession,
    sendTurn,
    steerTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    stopAll,
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  const replaceEventStream = (): void => {
    const previous = runtimeEventPubSub;
    runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    Effect.runSync(PubSub.shutdown(previous));
  };

  const updateSession = (
    threadId: ThreadId,
    update: (session: ProviderSession) => ProviderSession,
  ): void => {
    const existing = sessions.get(threadId);
    if (!existing) {
      return;
    }
    sessions.set(threadId, update(existing));
  };

  return {
    adapter,
    codexThreadAttachments,
    emit,
    updateSession,
    startSession,
    sendTurn,
    steerTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    stopAll,
    replaceEventStream,
  };
}

const advanceTestClock = (ms: number) =>
  TestClock.adjust(`${ms} millis`).pipe(Effect.andThen(Effect.yieldNow));

const hasMetricSnapshot = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.some(
    (snapshot) =>
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

function makeProviderServiceLayer() {
  const codex = makeFakeCodexAdapter();
  const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
  const testDriver = makeFakeCodexAdapter(TEST_DRIVER);
  const registry = makeAdapterRegistryMock({
    [ProviderDriverKind.make("codex")]: codex.adapter,
    [ProviderDriverKind.make("claudeAgent")]: claude.adapter,
    [TEST_DRIVER]: testDriver.adapter,
  });

  const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

  let resetRepository:
    | (() => Effect.Effect<void, ProviderSessionRuntimeRepositoryError>)
    | undefined;
  const testLayer = Layer.mergeAll(
    makeProviderServiceLive().pipe(
      Layer.provide(providerAdapterLayer),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    ),
    directoryLayer,
    SqlitePersistenceMemory,
    runtimeRepositoryLayer,
    NodeServices.layer,
  ).pipe(
    Layer.tap((context) =>
      Effect.sync(() => {
        const repository = Context.get(context, ProviderSessionRuntimeRepository);
        resetRepository = () =>
          repository
            .list()
            .pipe(
              Effect.flatMap((entries) =>
                Effect.forEach(
                  entries,
                  (entry) => repository.deleteByThreadId({ threadId: entry.threadId }),
                  { discard: true },
                ),
              ),
            );
      }),
    ),
  );
  const layer = it.layer(testLayer);
  const reset = async () => {
    await Effect.runPromise(
      Effect.all([codex.stopAll(), claude.stopAll(), testDriver.stopAll()], { discard: true }),
    );
    if (resetRepository) {
      await Effect.runPromise(resetRepository());
    }
    vi.clearAllMocks();
  };

  return {
    codex,
    claude,
    testDriver,
    layer,
    reset,
  };
}

it.effect("ProviderServiceLive catches stopAll failures during shutdown", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    codex.stopAll.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: String(CODEX_DRIVER),
          method: "stopAll",
          detail: "simulated stopAll failure",
        }),
      ),
    );
    const registry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
    });
    const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = Layer.mergeAll(
      makeProviderServiceLive().pipe(
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      ),
      directoryLayer,
      runtimeRepositoryLayer,
    );
    const scope = yield* Scope.make();
    const runtimeServices = yield* Layer.build(providerLayer).pipe(Scope.provide(scope));

    yield* Effect.gen(function* () {
      yield* ProviderService;
    }).pipe(Effect.provide(runtimeServices));
    const closeExit = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);

    assert.equal(Exit.isSuccess(closeExit), true);
    assert.equal(codex.stopAll.mock.calls.length, 1);
  }),
);

it.effect("ProviderServiceLive persists stopped runtime state before adapter stopAll", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-stopall-"));
    const dbPath = path.join(tempDir, "orchestration.sqlite");
    const codex = makeFakeCodexAdapter();
    codex.stopAll.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: String(CODEX_DRIVER),
          method: "stopAll",
          detail: "simulated stopAll failure",
        }),
      ),
    );
    const registry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
    });
    const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(makeSqlitePersistenceLive(dbPath)),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = Layer.mergeAll(
      makeProviderServiceLive().pipe(
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      ),
      directoryLayer,
      runtimeRepositoryLayer,
    );
    const scope = yield* Scope.make();
    const runtimeServices = yield* Layer.build(providerLayer).pipe(Scope.provide(scope));

    const threadId = asThreadId("thread-stopall-before-adapter-failure");
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "before shutdown",
        attachments: [],
      });
    }).pipe(Effect.provide(runtimeServices));

    const closeExit = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);
    assert.equal(Exit.isSuccess(closeExit), true);

    const persisted = yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntimeRepository;
      return yield* repository.getByThreadId({ threadId });
    }).pipe(Effect.provide(runtimeRepositoryLayer));

    assert.equal(Option.isSome(persisted), true);
    if (Option.isNone(persisted)) {
      return;
    }

    assert.equal(persisted.value.status, "stopped");
    const runtimePayload = persisted.value.runtimePayload as Record<string, unknown>;
    assert.equal(runtimePayload.activeTurnId, null);
    assert.equal(runtimePayload.lastRuntimeEvent, "provider.stopAll");

    fs.rmSync(tempDir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

const restart = makeProviderServiceLayer();
restart.layer("ProviderServiceLive runtime restart", (it) => {
  beforeEach(restart.reset);

  it.effect("stops only the targeted provider instance", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const codexThreadId = asThreadId("thread-codex-restart");
      const claudeThreadId = asThreadId("thread-claude-keep-running");

      yield* provider.startSession(codexThreadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: codexThreadId,
        runtimeMode: "full-access",
        cwd: "/repo/codex",
      });
      yield* provider.startSession(claudeThreadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId: claudeThreadId,
        runtimeMode: "full-access",
        cwd: "/repo/claude",
      });

      const result = yield* provider.restartProviderRuntime({
        instanceId: codexInstanceId,
      });

      assert.equal(result.instanceId, codexInstanceId);
      assert.equal(result.provider, CODEX_DRIVER);
      assert.equal(result.stoppedSessionCount, 1);
      assert.equal(restart.codex.stopAll.mock.calls.length, 1);
      assert.equal(restart.claude.stopAll.mock.calls.length, 0);

      const remainingSessions = yield* provider.listSessions();
      assert.deepEqual(
        remainingSessions.map((session) => session.threadId),
        [claudeThreadId],
      );

      const codexBinding = Option.getOrThrow(yield* directory.getBinding(codexThreadId));
      assert.equal(codexBinding.status, "stopped");
      assert.equal(codexBinding.providerInstanceId, codexInstanceId);
      assert.deepEqual(codexBinding.resumeCursor, {
        opaque: `resume-${String(codexThreadId)}`,
      });
      assert.equal((codexBinding.runtimePayload as { activeTurnId?: unknown }).activeTurnId, null);
      assert.equal(
        (codexBinding.runtimePayload as { lastRuntimeEvent?: unknown }).lastRuntimeEvent,
        "provider.runtime.restart",
      );

      const claudeBinding = Option.getOrThrow(yield* directory.getBinding(claudeThreadId));
      assert.equal(claudeBinding.status, "running");
    }),
  );
});

it.effect("ProviderServiceLive rejects new sessions for disabled providers", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
    const registryBase = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
      [CLAUDE_AGENT_DRIVER]: claude.adapter,
    });
    const registry: ProviderAdapterRegistryShape = {
      ...registryBase,
      getInstanceInfo: (instanceId) =>
        instanceId === claudeAgentInstanceId
          ? Effect.succeed({
              instanceId,
              driverKind: CLAUDE_AGENT_DRIVER,
              displayName: undefined,
              enabled: false,
              continuationIdentity: {
                driverKind: CLAUDE_AGENT_DRIVER,
                continuationKey: "claudeAgent:instance:claudeAgent",
              },
            })
          : registryBase.getInstanceInfo(instanceId),
    };
    const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerAdapterLayer),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    const failure = yield* Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-disabled"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-disabled"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer)),
    );

    assert.instanceOf(failure, ProviderValidationError);
    assert.include(failure.issue, "Provider instance 'claudeAgent' is disabled");
    assert.equal(claude.startSession.mock.calls.length, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive allows enabled custom instances when legacy driver is disabled",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const driverKind = CODEX_DRIVER;
      const codex = makeFakeCodexAdapter();
      const unsupported = () =>
        new ProviderUnsupportedError({
          provider: driverKind,
        });
      const registry: ProviderAdapterRegistryShape = {
        getByInstance: (requestedInstanceId) =>
          requestedInstanceId === instanceId
            ? Effect.succeed(codex.adapter)
            : Effect.fail(unsupported()),
        getInstanceInfo: (requestedInstanceId) =>
          requestedInstanceId === instanceId
            ? Effect.succeed({
                instanceId,
                driverKind,
                displayName: "Codex Personal",
                enabled: true,
                continuationIdentity: {
                  driverKind,
                  continuationKey: "codex:/Users/example/.codex",
                },
              })
            : Effect.fail(unsupported()),
        listInstances: () => Effect.succeed([instanceId]),
        listProviders: () => Effect.succeed([driverKind] as const),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
          PubSub.subscribe(pubsub),
        ),
      };
      const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
      const serverSettingsLayer = ServerSettingsService.layerTest({
        providers: {
          codex: {
            enabled: false,
          },
        },
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(serverSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      const session = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-enabled-custom"), {
          provider: driverKind,
          providerInstanceId: instanceId,
          threadId: asThreadId("thread-enabled-custom"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer));

      assert.equal(session.providerInstanceId, instanceId);
      assert.equal(codex.startSession.mock.calls.length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("requires exact manual send authority for the bound Grok adapter", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("paid_workspace");
    const otherInstanceId = ProviderInstanceId.make("another_paid_workspace");
    const modelSelection = { instanceId, model: "grok-fixture" };
    const grok = makeFakeCodexAdapter(GROK_API_DRIVER_KIND);
    const base = makeAdapterRegistryMock({ [GROK_API_DRIVER_KIND]: grok.adapter });
    const registry: ProviderAdapterRegistryShape = {
      ...base,
      getByInstance: () => Effect.succeed(grok.adapter),
      listInstances: () => Effect.succeed([instanceId]),
      getInstanceInfo: () =>
        Effect.succeed({
          instanceId,
          driverKind: GROK_API_DRIVER_KIND,
          displayName: undefined,
          enabled: true,
          continuationIdentity: {
            driverKind: GROK_API_DRIVER_KIND,
            continuationKey: "fixture",
          },
        }),
    };
    const directoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(ProviderSessionRuntimeRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
    );
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-paid-workspace");
      yield* provider.startSession(threadId, {
        provider: GROK_API_DRIVER_KIND,
        providerInstanceId: instanceId,
        threadId,
        runtimeMode: "approval-required",
        modelSelection,
      });
      const input = { threadId, input: "Only send with exact authority", modelSelection };
      const unauthorized = yield* provider.sendTurn(input).pipe(Effect.flip);
      assert.instanceOf(unauthorized, ProviderAdapterRequestError);
      const mismatched = yield* provider
        .sendTurn({
          ...input,
          paidApiManualSendInstanceId: otherInstanceId,
        })
        .pipe(Effect.flip);
      assert.instanceOf(mismatched, ProviderAdapterRequestError);
      assert.equal(grok.sendTurn.mock.calls.length, 0);

      yield* provider.sendTurn({ ...input, paidApiManualSendInstanceId: instanceId });
      assert.equal(grok.sendTurn.mock.calls.length, 1);
      assert.include(grok.sendTurn.mock.calls[0]?.[0]?.input, input.input);
    }).pipe(Effect.provide(providerLayer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive rejects new sessions for disabled custom instances", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex_personal");
    const driverKind = ProviderDriverKind.make("codex");
    const codex = makeFakeCodexAdapter();
    const unsupported = () =>
      new ProviderUnsupportedError({
        provider: ProviderDriverKind.make("codex"),
      });
    const registry: ProviderAdapterRegistryShape = {
      getByInstance: (requestedInstanceId) =>
        requestedInstanceId === instanceId
          ? Effect.succeed(codex.adapter)
          : Effect.fail(unsupported()),
      getInstanceInfo: (requestedInstanceId) =>
        requestedInstanceId === instanceId
          ? Effect.succeed({
              instanceId,
              driverKind,
              displayName: "Codex Personal",
              enabled: false,
              continuationIdentity: {
                driverKind,
                continuationKey: "codex:/Users/example/.codex",
              },
            })
          : Effect.fail(unsupported()),
      listInstances: () => Effect.succeed([instanceId]),
      listProviders: () => Effect.succeed([CODEX_DRIVER] as const),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
        PubSub.subscribe(pubsub),
      ),
    };
    const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerAdapterLayer),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    const failure = yield* Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-disabled-instance"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          threadId: asThreadId("thread-disabled-instance"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer)),
    );

    assert.instanceOf(failure, ProviderValidationError);
    assert.include(failure.issue, "Provider instance 'codex_personal' is disabled");
    assert.equal(codex.startSession.mock.calls.length, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const routing = makeProviderServiceLayer();

it.effect("ProviderServiceLive writes canonical events to the emitting thread segment", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const canonicalEvents: ProviderRuntimeEvent[] = [];
    const canonicalThreadIds: Array<string | null> = [];
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive({
      canonicalEventLogger: {
        filePath: "memory://provider-canonical-events",
        write: (event, threadId) => {
          canonicalEvents.push(event as ProviderRuntimeEvent);
          canonicalThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    }).pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      yield* ProviderService;
      yield* advanceTestClock(10);
      codex.emit({
        eventId: asEventId("evt-canonical-thread-segment"),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-canonical-thread-segment"),
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "turn.completed",
        payload: {
          state: "completed",
        },
      });
      yield* advanceTestClock(20);
    }).pipe(Effect.provide(providerLayer));

    assert.equal(canonicalEvents.length, 1);
    assert.equal(canonicalEvents[0]?.threadId, "thread-canonical-thread-segment");
    assert.deepEqual(canonicalThreadIds, ["thread-canonical-thread-segment"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("bounds the daemon journal handoff independently of ancillary subscribers", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const logged: ProviderRuntimeEvent[] = [];
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const directoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(
        ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory)),
      ),
    );
    const providerLayer = makeProviderServiceLive({
      boundedJournalHandoff: true,
      canonicalEventLogger: {
        filePath: "memory://daemon-journal-handoff",
        write: (event) =>
          Effect.sync(() => {
            logged.push(event as ProviderRuntimeEvent);
          }),
        close: () => Effect.void,
      },
    }).pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      yield* Stream.runForEach(provider.streamEvents, () => Effect.never).pipe(Effect.forkChild);
      yield* advanceTestClock(10);
      const events = Array.from(
        { length: 7 },
        (_, index) =>
          ({
            eventId: asEventId(`evt-bounded-handoff-${index}`),
            provider: ProviderDriverKind.make("codex"),
            threadId: asThreadId("thread-bounded-handoff"),
            createdAt: "2026-01-01T00:00:00.000Z",
            type: "turn.completed",
            payload: { state: "completed" },
          }) satisfies ProviderRuntimeEvent,
      );
      for (const event of events) codex.emit(event);
      yield* advanceTestClock(20);
      const expectedIds = events.map((event) => event.eventId);
      assert.ok(logged.length > 0 && logged.length < events.length);
      assert.deepEqual(
        logged.map((event) => event.eventId),
        expectedIds.slice(0, logged.length),
      );

      assert.ok(provider.subscribeCanonicalEvents);
      const canonicalEvents = yield* provider.subscribeCanonicalEvents();
      const delivered = yield* canonicalEvents.pipe(Stream.take(events.length), Stream.runCollect);
      assert.deepEqual(
        delivered.map((event) => event.eventId),
        expectedIds,
      );
      assert.deepEqual(
        logged.map((event) => event.eventId),
        expectedIds,
      );
    }).pipe(Effect.provide(providerLayer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive keeps persisted resumable sessions on startup", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-"));
    const dbPath = path.join(tempDir, "orchestration.sqlite");

    const codex = makeFakeCodexAdapter();
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });

    const persistenceLayer = makeSqlitePersistenceLive(dbPath);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(persistenceLayer),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

    yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      yield* directory.upsert({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: ThreadId.make("thread-stale"),
      });
    }).pipe(Effect.provide(directoryLayer));

    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      yield* ProviderService;
    }).pipe(Effect.provide(providerLayer));

    const persistedProvider = yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      return yield* directory.getProvider(asThreadId("thread-stale"));
    }).pipe(Effect.provide(directoryLayer));
    assert.equal(persistedProvider, "codex");

    const runtime = yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntimeRepository;
      return yield* repository.getByThreadId({
        threadId: asThreadId("thread-stale"),
      });
    }).pipe(Effect.provide(runtimeRepositoryLayer));
    assert.equal(Option.isSome(runtime), true);

    const legacyTableRows = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name = 'provider_sessions'
      `;
    }).pipe(Effect.provide(persistenceLayer));
    assert.equal(legacyTableRows.length, 0);

    fs.rmSync(tempDir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive restores rollback routing after restart using persisted thread mapping",
  () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-restart-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstCodex = makeFakeCodexAdapter();
      const firstRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: firstCodex.adapter,
      });

      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );
      const updatedResumeCursor = {
        threadId: asThreadId("thread-1"),
        resume: "resume-session-1",
        resumeSessionAt: "assistant-message-1",
        turnCount: 1,
      };

      const startedSession = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-1");
        const session = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          threadId,
        });
        firstCodex.updateSession(threadId, (existing) => ({
          ...existing,
          status: "ready",
          resumeCursor: updatedResumeCursor,
          updatedAt: "2026-01-01T00:00:01.000Z",
        }));
        return session;
      }).pipe(Effect.provide(firstProviderLayer));

      const persistedAfterStopAll = yield* Effect.gen(function* () {
        const repository = yield* ProviderSessionRuntimeRepository;
        return yield* repository.getByThreadId({
          threadId: startedSession.threadId,
        });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persistedAfterStopAll), true);
      if (Option.isSome(persistedAfterStopAll)) {
        assert.equal(persistedAfterStopAll.value.status, "stopped");
        assert.deepEqual(persistedAfterStopAll.value.resumeCursor, updatedResumeCursor);
      }

      const secondCodex = makeFakeCodexAdapter();
      const secondRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: secondCodex.adapter,
      });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      secondCodex.startSession.mockClear();
      secondCodex.rollbackThread.mockClear();

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.rollbackConversation({
          threadId: startedSession.threadId,
          numTurns: 1,
        });
      }).pipe(Effect.provide(secondProviderLayer));

      assert.equal(secondCodex.startSession.mock.calls.length, 1);
      const resumedStartInput = secondCodex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, updatedResumeCursor);
        assert.equal(startPayload.threadId, startedSession.threadId);
      }
      assert.equal(secondCodex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = secondCodex.rollbackThread.mock.calls[0];
      assert.equal(typeof rollbackCall?.[0], "string");
      assert.equal(rollbackCall?.[1], 1);

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

routing.layer("ProviderServiceLive routing", (it) => {
  beforeEach(routing.reset);

  it.effect(
    "binds attachment operations to the current live Codex instance without session recovery",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("attachment-routing");
        const input = {
          threadId,
          providerInstanceId: codexInstanceId,
          action: { kind: "list" },
        } as const;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(provider.codexThreadAttachments!(input))));
        assert.equal(routing.codex.startSession.mock.calls.length, 0);
        yield* provider.startSession(threadId, {
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
        });
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              provider.codexThreadAttachments!({
                ...input,
                providerInstanceId: claudeAgentInstanceId,
              }),
            ),
          ),
        );
        assert.equal(routing.codex.codexThreadAttachments.mock.calls.length, 0);
        assert.deepEqual(yield* provider.codexThreadAttachments!(input), {
          data: [],
          nextCursor: null,
        });
        routing.codex.codexThreadAttachments.mockImplementationOnce(() =>
          provider
            .startSession(threadId, {
              threadId,
              provider: CLAUDE_AGENT_DRIVER,
              providerInstanceId: claudeAgentInstanceId,
              runtimeMode: "full-access",
            })
            .pipe(Effect.as({ data: [], nextCursor: null }), Effect.orDie),
        );
        assert.isTrue(Exit.isFailure(yield* Effect.exit(provider.codexThreadAttachments!(input))));
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              provider.codexThreadAttachments!({
                ...input,
                providerInstanceId: claudeAgentInstanceId,
              }),
            ),
          ),
        );
        assert.equal(routing.claude.codexThreadAttachments.mock.calls.length, 0);
      }),
  );

  it.effect("routes provider operations and rollback conversation", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      assert.equal(session.provider, "codex");

      const sessions = yield* provider.listSessions();
      assert.equal(sessions.length, 1);

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      yield* provider.interruptTurn({ threadId: session.threadId });
      assert.deepEqual(routing.codex.interruptTurn.mock.calls, [[session.threadId, undefined]]);

      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-1"),
        decision: "accept",
      });
      assert.deepEqual(routing.codex.respondToRequest.mock.calls, [
        [session.threadId, asRequestId("req-1"), "accept"],
      ]);

      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-user-input-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      assert.deepEqual(routing.codex.respondToUserInput.mock.calls, [
        [
          session.threadId,
          asRequestId("req-user-input-1"),
          {
            sandbox_mode: "workspace-write",
          },
        ],
      ]);

      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 0,
      });

      yield* provider.stopSession({ threadId: session.threadId });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "after-stop",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, session.resumeCursor);
        assert.equal(startPayload.threadId, session.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("bounds an unconfirmed native turn interrupt before the HTTP timeout", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("stop-pending");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      const turn = yield* provider.sendTurn({ threadId, input: "First prompt" });
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      routing.codex.interruptTurn.mockImplementation(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      );

      const request = yield* provider
        .interruptTurn({ threadId, turnId: turn.turnId })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("27 seconds");
      const error = yield* Fiber.join(request);
      assert.instanceOf(error, ProviderAdapterRequestError);
      assert.equal(error.detail, "Stop confirmation pending");
      yield* Deferred.await(interrupted);
      assert.deepEqual(routing.codex.interruptTurn.mock.calls, [[threadId, turn.turnId]]);
      assert.deepEqual(routing.codex.stopSession.mock.calls, []);
    }),
  );

  it.effect(
    "routes direct Codex sendTurn through steer while the adapter owns an active turn",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const runtimeRepository = yield* ProviderSessionRuntimeRepository;

        const session = yield* provider.startSession(asThreadId("thread-active"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId: asThreadId("thread-active"),
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });
        routing.codex.updateSession(session.threadId, (current) => ({
          ...current,
          status: "running",
          activeTurnId: asTurnId("turn-active"),
        }));
        routing.codex.sendTurn.mockClear();
        routing.codex.steerTurn.mockClear();

        const turn = yield* provider.sendTurn({
          threadId: session.threadId,
          input: "this must be steered or queued",
          attachments: [],
        });

        assert.equal(turn.turnId, asTurnId("turn-active"));
        assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
        assert.equal(routing.codex.steerTurn.mock.calls.length, 1);
        assert.deepEqual(routing.codex.steerTurn.mock.calls[0]?.[0], {
          threadId: session.threadId,
          expectedTurnId: asTurnId("turn-active"),
          input: withTaskContinuityGuidance("this must be steered or queued"),
        });
        assert.deepEqual(routing.codex.interruptTurn.mock.calls, []);

        const runningRuntime = yield* runtimeRepository.getByThreadId({
          threadId: session.threadId,
        });
        assert.equal(Option.isSome(runningRuntime), true);
        if (Option.isSome(runningRuntime)) {
          const payload = runningRuntime.value.runtimePayload;
          assert.equal(payload !== null && typeof payload === "object", true);
          if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
            const runtimePayload = payload as {
              activeTurnId: string | null;
              lastRuntimeEvent: string | null;
            };
            assert.equal(runtimePayload.activeTurnId, "turn-active");
            assert.equal(runtimePayload.lastRuntimeEvent, "provider.steerTurn");
          }
        }
      }),
  );

  it.effect(
    "routes direct Claude sendTurn into its queued follow-up path while a turn is active",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;

        const session = yield* provider.startSession(asThreadId("thread-claude-active"), {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-claude-active"),
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });
        routing.claude.updateSession(session.threadId, (current) => ({
          ...current,
          status: "running",
          activeTurnId: asTurnId("turn-claude-active"),
        }));
        routing.claude.sendTurn.mockClear();
        routing.claude.steerTurn.mockClear();

        const turn = yield* provider.sendTurn({
          threadId: session.threadId,
          input: "queue this without interrupting Claude",
          interactionMode: "default",
          attachments: [],
        });

        assert.equal(turn.turnId, asTurnId("turn-claude-active"));
        assert.equal(routing.claude.sendTurn.mock.calls.length, 0);
        assert.equal(routing.claude.steerTurn.mock.calls.length, 1);
        assert.deepEqual(routing.claude.steerTurn.mock.calls[0]?.[0], {
          threadId: session.threadId,
          expectedTurnId: asTurnId("turn-claude-active"),
          interactionMode: "default",
          input: withTaskContinuityGuidance(
            "queue this without interrupting Claude",
            CLAUDE_AGENT_DRIVER,
          ),
        });
        routing.claude.steerTurn.mockReturnValueOnce(
          Effect.fail(new ProviderAdapterPermissionModeChangePendingError()),
        );
        const deferred = yield* Effect.flip(
          provider.sendTurn({
            threadId: session.threadId,
            input: "Only make a plan.",
            interactionMode: "plan",
          }),
        );
        assert.equal(deferred._tag, "ProviderAdapterPermissionModeChangePendingError");
        assert.equal(routing.claude.steerTurn.mock.calls[1]?.[0].interactionMode, "plan");
        assert.deepEqual(routing.claude.sendTurn.mock.calls, []);
        assert.deepEqual(routing.claude.interruptTurn.mock.calls, []);
      }),
  );

  it.effect(
    "adds continuity guidance once for normal sends and direct steers across providers",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        for (const [driver, instance, adapter] of [
          [CODEX_DRIVER, codexInstanceId, routing.codex],
          [CLAUDE_AGENT_DRIVER, claudeAgentInstanceId, routing.claude],
          [TEST_DRIVER, ProviderInstanceId.make("testDriver"), routing.testDriver],
        ] as const) {
          const threadId = asThreadId(`thread-continuity-${driver}`);
          yield* provider.startSession(threadId, {
            provider: driver,
            providerInstanceId: instance,
            threadId,
            runtimeMode: "full-access",
          });
          const attachments = [
            {
              type: "image" as const,
              id: "continuity-image",
              name: "example.png",
              mimeType: "image/png",
              sizeBytes: 12,
            },
          ];
          const sendInput: ProviderSendTurnInput = {
            threadId,
            input: "Also check this image.\nKeep the current task going.",
            attachments,
          };
          const original = JSON.stringify(sendInput);
          adapter.sendTurn.mockClear();
          yield* provider.sendTurn(sendInput);
          assert.deepEqual(adapter.sendTurn.mock.calls[0]?.[0], {
            ...sendInput,
            input: withTaskContinuityGuidance(sendInput.input, driver),
          });
          assert.equal(
            adapter.sendTurn.mock.calls[0]?.[0]?.input?.includes("<club-code-permissions>"),
            driver === CLAUDE_AGENT_DRIVER,
          );
          assert.equal(JSON.stringify(sendInput), original);

          if (adapter.adapter.capabilities.liveSteer !== "supported") {
            continue;
          }

          const steerInput: ProviderSteerTurnInput = {
            threadId,
            expectedTurnId: asTurnId("continuity-active-turn"),
            input: "Instead, pause the deployment and check the failure.",
            attachments,
          };
          adapter.steerTurn.mockClear();
          yield* provider.steerTurn(steerInput);
          const outgoing = adapter.steerTurn.mock.calls[0]?.[0];
          assert.deepEqual(outgoing, {
            ...steerInput,
            input: withTaskContinuityGuidance(steerInput.input, driver),
          });
          assert.equal(outgoing?.input?.split("<club-code-task-continuity>").length, 2);
          assert.deepEqual(adapter.interruptTurn.mock.calls, []);
          assert.deepEqual(adapter.stopSession.mock.calls, []);
        }
      }),
  );

  it.effect("keeps attachments when adding guidance to attachment-only requests", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-continuity-attachment");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      const attachments = [
        {
          type: "image" as const,
          id: "attachment-only-image",
          name: "example.png",
          mimeType: "image/png",
          sizeBytes: 12,
        },
      ];
      yield* provider.sendTurn({ threadId, attachments });
      assert.deepEqual(routing.codex.sendTurn.mock.calls.at(-1)?.[0], {
        threadId,
        input: withTaskContinuityGuidance(undefined),
        attachments,
      });
      yield* provider.steerTurn({
        threadId,
        expectedTurnId: asTurnId("attachment-active"),
        attachments,
      });
      assert.deepEqual(routing.codex.steerTurn.mock.calls.at(-1)?.[0], {
        threadId,
        expectedTurnId: asTurnId("attachment-active"),
        input: withTaskContinuityGuidance(undefined),
        attachments,
      });
    }),
  );

  it.effect("rejects empty requests before adding continuity guidance", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-empty-continuity");
      const sendFailure = yield* Effect.flip(provider.sendTurn({ threadId }));
      const steerFailure = yield* Effect.flip(
        provider.steerTurn({
          threadId,
          expectedTurnId: asTurnId("empty-active-turn"),
        }),
      );
      assert.equal(sendFailure._tag, "ProviderValidationError");
      assert.equal(steerFailure._tag, "ProviderValidationError");
      assert.deepEqual(routing.codex.sendTurn.mock.calls, []);
      assert.deepEqual(routing.codex.steerTurn.mock.calls, []);
    }),
  );

  it.effect("recovers stale persisted sessions for rollback by resuming thread identity", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopSession(initial.threadId);
      routing.codex.startSession.mockClear();
      routing.codex.rollbackThread.mockClear();

      yield* provider.rollbackConversation({
        threadId: initial.threadId,
        numTurns: 1,
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = routing.codex.rollbackThread.mock.calls[0];
      assert.equal(rollbackCall?.[1], 1);
    }),
  );

  it.effect("preserves the persisted binding when stopping a session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const initial = yield* provider.startSession(asThreadId("thread-reap-preserve"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-reap-preserve"),
        cwd: "/tmp/project-reap-preserve",
        runtimeMode: "full-access",
      });

      yield* provider.stopSession({ threadId: initial.threadId });

      const persistedAfterStop = yield* runtimeRepository.getByThreadId({
        threadId: initial.threadId,
      });
      assert.equal(Option.isSome(persistedAfterStop), true);
      if (Option.isSome(persistedAfterStop)) {
        assert.equal(persistedAfterStop.value.status, "stopped");
        assert.deepEqual(persistedAfterStop.value.resumeCursor, initial.resumeCursor);
      }

      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume after reap",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-reap-preserve");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("routes explicit claudeAgent provider session starts to the claude adapter", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-claude"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-claude"),
        cwd: "/tmp/project-claude",
        runtimeMode: "full-access",
      });

      assert.equal(session.provider, "claudeAgent");
      assert.equal(routing.claude.startSession.mock.calls.length, 1);
      const startInput = routing.claude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof startInput === "object" && startInput !== null, true);
      if (startInput && typeof startInput === "object") {
        const startPayload = startInput as {
          provider?: string;
          providerInstanceId?: ProviderInstanceId;
          cwd?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.providerInstanceId, claudeAgentInstanceId);
        assert.equal(startPayload.cwd, "/tmp/project-claude");
      }
    }),
  );

  it.effect("dies when an active session conflicts with its persisted binding", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("thread-binding-mismatch");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-binding-mismatch",
        runtimeMode: "full-access",
      });
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        runtimeMode: "full-access",
      });

      const exit = yield* Effect.exit(provider.listSessions());
      assert.equal(Exit.hasDies(exit), true);
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
    }),
  );

  it.effect("stops stale sessions in other providers after a successful replacement start", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-provider-replacement");

      const codexSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      routing.codex.stopSession.mockClear();
      routing.claude.stopSession.mockClear();

      const claudeSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      assert.equal(codexSession.provider, "codex");
      assert.equal(claudeSession.provider, "claudeAgent");
      assert.deepEqual(routing.codex.stopSession.mock.calls, [[threadId]]);
      assert.equal(routing.claude.stopSession.mock.calls.length, 0);

      const sessions = yield* provider.listSessions();
      assert.deepEqual(
        sessions
          .filter((session) => session.threadId === threadId)
          .map((session) => session.provider),
        ["claudeAgent"],
      );
    }),
  );

  it.effect("stops the bound provider before starting a replacement provider", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-provider-replacement-order");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement-order",
        runtimeMode: "full-access",
      });

      const calls: string[] = [];
      const stopClaude = routing.claude.stopSession.getMockImplementation();
      const startCodex = routing.codex.startSession.getMockImplementation();
      assert.ok(stopClaude);
      assert.ok(startCodex);
      routing.claude.stopSession.mockImplementationOnce((stoppedThreadId) =>
        Effect.sync(() => calls.push("stop-claude")).pipe(
          Effect.andThen(stopClaude(stoppedThreadId)),
        ),
      );
      routing.codex.startSession.mockImplementationOnce((input) => {
        calls.push("start-codex");
        return startCodex(input);
      });

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement-order",
        runtimeMode: "full-access",
      });

      assert.deepEqual(calls, ["stop-claude", "start-codex"]);
    }),
  );

  it.effect("does not start a replacement when the bound provider cannot be stopped", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-provider-replacement-stop-failure");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        runtimeMode: "full-access",
      });

      routing.codex.startSession.mockClear();
      routing.claude.stopSession.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "claudeAgent",
            method: "stopSession",
            detail: "still active",
          }),
        ),
      );

      const exit = yield* Effect.exit(
        provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        }),
      );

      assert.equal(Exit.isFailure(exit), true);
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("recovers stale sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project-send-turn",
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-send-turn");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("recovers stale Claude sessions with the next turn's mode and persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-claude-send-turn"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-claude-send-turn"),
        cwd: "/tmp/project-claude-send-turn",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "effort", value: "max" }],
        ),
        runtimeMode: "full-access",
      });

      yield* routing.claude.stopAll();
      routing.claude.startSession.mockClear();
      routing.claude.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume with claude",
        interactionMode: "auto",
        attachments: [],
      });

      assert.equal(routing.claude.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.claude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          interactionMode?: string;
          modelSelection?: unknown;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.cwd, "/tmp/project-claude-send-turn");
        assert.equal(startPayload.interactionMode, "auto");
        assert.deepEqual(
          startPayload.modelSelection,
          createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-6", [
            { id: "effort", value: "max" },
          ]),
        );
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.claude.sendTurn.mock.calls.length, 1);
      assert.deepEqual(routing.claude.sendTurn.mock.calls[0]?.[0], {
        threadId: initial.threadId,
        input: withTaskContinuityGuidance("resume with claude", CLAUDE_AGENT_DRIVER),
        interactionMode: "auto",
        attachments: [],
      });
    }),
  );

  it.effect("lists no sessions after adapter runtime clears", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });
      yield* provider.startSession(asThreadId("thread-2"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-2"),
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      yield* routing.claude.stopAll();

      const remaining = yield* provider.listSessions();
      assert.equal(remaining.length, 0);
    }),
  );

  it.effect("persists runtime status transitions in provider_session_runtime", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const threadId = asThreadId("thread-runtime-status");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const runningRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runningRuntime), true);
      if (Option.isSome(runningRuntime)) {
        assert.equal(runningRuntime.value.status, "running");
        assert.deepEqual(runningRuntime.value.resumeCursor, session.resumeCursor);
        const payload = runningRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            cwd: string;
            model: string | null;
            activeTurnId: string | null;
            lastError: string | null;
            lastRuntimeEvent: string | null;
            runtimeOwnerId: string;
            runtimeOwnerPid: number;
            runtimeOwnerStartedAt: string;
            runtimeOwnerHeartbeatAt: string;
          };
          assert.equal(runtimePayload.cwd, session.cwd);
          assert.equal(runtimePayload.model, null);
          assert.equal(runtimePayload.activeTurnId, `turn-${String(session.threadId)}`);
          assert.equal(runtimePayload.lastError, null);
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.sendTurn");
          assert.match(runtimePayload.runtimeOwnerId, /^[0-9a-f-]{36}$/u);
          assert.equal(runtimePayload.runtimeOwnerPid, process.pid);
          assert.equal(Number.isNaN(Date.parse(runtimePayload.runtimeOwnerStartedAt)), false);
          assert.equal(Number.isNaN(Date.parse(runtimePayload.runtimeOwnerHeartbeatAt)), false);
        }
      }
    }),
  );

  it.effect("reports a locally owned session inventory as available", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const emptyInventory = yield* provider.listSessionsInventory();
      assert.isTrue(emptyInventory.available);
      assert.equal(emptyInventory.sessions.length, 0);

      const threadId = asThreadId("thread-inventory-available");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });

      const inventory = yield* provider.listSessionsInventory();
      assert.isTrue(inventory.available);
      assert.deepEqual(
        inventory.sessions.map((session) => session.threadId),
        [threadId],
      );
    }),
  );

  it.effect("writes a live runtime owner lease for every listed running session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const threadId = asThreadId("thread-runtime-owner-lease");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      yield* provider.listSessions();

      const persisted = yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
      assert.equal(Option.isSome(persisted), true);
      if (Option.isNone(persisted)) {
        return;
      }
      const payload = persisted.value.runtimePayload as Record<string, unknown>;
      assert.equal(
        hasLiveProviderRuntimeOwner(payload, Date.parse(String(payload.runtimeOwnerHeartbeatAt))),
        true,
      );
      assert.equal(payload.runtimeOwnerPid, process.pid);
    }),
  );

  it.effect("routes live steering and preserves the expected active turn id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const threadId = asThreadId("thread-runtime-steer");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      routing.codex.steerTurn.mockClear();
      const result = yield* provider.steerTurn({
        threadId: session.threadId,
        expectedTurnId: asTurnId("turn-active"),
        input: "adjust course",
        attachments: [],
      });

      assert.equal(result.turnId, asTurnId("turn-active"));
      assert.equal(routing.codex.steerTurn.mock.calls.length, 1);
      assert.deepEqual(routing.codex.steerTurn.mock.calls[0]?.[0], {
        threadId,
        expectedTurnId: asTurnId("turn-active"),
        input: withTaskContinuityGuidance("adjust course"),
        attachments: [],
      });

      const runningRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runningRuntime), true);
      if (Option.isSome(runningRuntime)) {
        const payload = runningRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            activeTurnId: string | null;
            lastRuntimeEvent: string | null;
          };
          assert.equal(runtimePayload.activeTurnId, "turn-active");
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.steerTurn");
        }
      }
    }),
  );

  it.effect("persists resume cursors emitted by runtime lifecycle events", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("thread-runtime-resume-cursor");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* advanceTestClock(50);

      const resumeCursor = {
        threadId,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        resumeSessionAt: "assistant-runtime-resume",
        turnCount: 1,
      };
      routing.claude.emit({
        type: "turn.completed",
        eventId: asEventId("evt-runtime-resume-cursor"),
        provider: ProviderDriverKind.make("claudeAgent"),
        createdAt: "2026-01-01T00:00:10.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-runtime-resume-cursor"),
        payload: {
          state: "completed",
          resumeCursor,
        },
      });
      yield* advanceTestClock(50);

      const persisted = yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
      assert.equal(Option.isSome(persisted), true);
      if (Option.isSome(persisted)) {
        assert.deepEqual(persisted.value.resumeCursor, resumeCursor);
      }
    }),
  );

  it.effect("reuses persisted resume cursor when startSession is called after a restart", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-start-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const firstRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("claudeAgent")]: firstClaude.adapter,
      });
      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      const initial = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-claude-start"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-claude-start"),
          cwd: "/tmp/project-claude-start",
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(firstProviderLayer));

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.listSessions();
      }).pipe(Effect.provide(firstProviderLayer));

      const secondClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const secondRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("claudeAgent")]: secondClaude.adapter,
      });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      secondClaude.startSession.mockClear();

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.startSession(initial.threadId, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: initial.threadId,
          cwd: "/tmp/project-claude-start",
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(secondProviderLayer));

      assert.equal(secondClaude.startSession.mock.calls.length, 1);
      const resumedStartInput = secondClaude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.cwd, "/tmp/project-claude-start");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Codex reports a stale rollout with two different wordings depending on the
  // native runtime version. Both must trigger exactly one fresh-start retry.
  const expectCodexStaleRolloutRecovery = (scenario: {
    readonly threadSuffix: string;
    readonly detail: string;
  }) =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-codex-rollout-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );

      const threadId = asThreadId(`thread-codex-missing-rollout-${scenario.threadSuffix}`);
      const staleResumeCursor = { threadId: "019ea1bf-c1d5-7800-9813-0ccf59d77847" };

      yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory;
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
          status: "stopped",
          resumeCursor: staleResumeCursor,
          runtimePayload: {
            cwd: "/tmp/project-codex-rollout",
          },
        });
      }).pipe(Effect.provide(directoryLayer));

      const codex = makeFakeCodexAdapter(CODEX_DRIVER);
      codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.fail(
          new ProviderAdapterProcessError({
            provider: CODEX_DRIVER,
            threadId: input.threadId,
            detail: scenario.detail,
          }),
        ),
      );

      const registry = makeAdapterRegistryMock({
        [CODEX_DRIVER]: codex.adapter,
      });
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      const session = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer));

      assert.equal(session.provider, CODEX_DRIVER);
      assert.equal(codex.startSession.mock.calls.length, 2);
      assert.deepEqual(codex.startSession.mock.calls[0]?.[0].resumeCursor, staleResumeCursor);
      assert.equal("resumeCursor" in (codex.startSession.mock.calls[1]?.[0] ?? {}), false);

      const persisted = yield* Effect.gen(function* () {
        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        return yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persisted), true);
      if (Option.isSome(persisted)) {
        assert.notDeepEqual(persisted.value.resumeCursor, staleResumeCursor);
      }

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer));

  it.effect("starts fresh when a persisted Codex resume cursor points at a missing rollout", () =>
    expectCodexStaleRolloutRecovery({
      threadSuffix: "no-rollout-found",
      detail: "no rollout found for thread id 019ea1bf-c1d5-7800-9813-0ccf59d77847",
    }),
  );

  it.effect("starts fresh when Codex cannot resolve the persisted rollout path", () =>
    expectCodexStaleRolloutRecovery({
      threadSuffix: "unresolvable-rollout-path",
      detail:
        "failed to resolve rollout path `/tmp/rollout-019ea1bf-c1d5-7800-9813-0ccf59d77847.jsonl`: file does not exist",
    }),
  );

  it.effect("starts fresh when a persisted Claude resume cursor is rejected", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-claude-resume-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );

      const threadId = asThreadId("thread-claude-rejected-resume");
      const staleResumeCursor = {
        threadId,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        turnCount: 4,
      };

      yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory;
        yield* directory.upsert({
          threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimeMode: "full-access",
          status: "stopped",
          resumeCursor: staleResumeCursor,
          runtimePayload: {
            cwd: "/tmp/project-claude-rejected-resume",
          },
        });
      }).pipe(Effect.provide(directoryLayer));

      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      claude.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.fail(
          new ProviderAdapterProcessError({
            provider: CLAUDE_AGENT_DRIVER,
            threadId: input.threadId,
            detail: "Claude Code process exited with code 1",
            cause: new Error(
              "No conversation found with session ID: 550e8400-e29b-41d4-a716-446655440000",
            ),
          }),
        ),
      );

      const registry = makeAdapterRegistryMock({
        [CLAUDE_AGENT_DRIVER]: claude.adapter,
      });
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      const session = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer));

      assert.equal(session.provider, CLAUDE_AGENT_DRIVER);
      assert.equal(claude.startSession.mock.calls.length, 2);
      assert.deepEqual(claude.startSession.mock.calls[0]?.[0].resumeCursor, staleResumeCursor);
      assert.equal("resumeCursor" in (claude.startSession.mock.calls[1]?.[0] ?? {}), false);

      const persisted = yield* Effect.gen(function* () {
        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        return yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persisted), true);
      if (Option.isSome(persisted)) {
        assert.notDeepEqual(persisted.value.resumeCursor, staleResumeCursor);
      }

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recovers stale Claude sendTurn sessions by dropping rejected resume cursors", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "t3-provider-service-claude-send-resume-"),
      );
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );

      const threadId = asThreadId("thread-claude-send-rejected-resume");
      const staleResumeCursor = {
        threadId,
        resume: "650e8400-e29b-41d4-a716-446655440000",
        turnCount: 6,
      };

      yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory;
        yield* directory.upsert({
          threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimeMode: "full-access",
          status: "stopped",
          resumeCursor: staleResumeCursor,
          runtimePayload: {
            cwd: "/tmp/project-claude-send-rejected-resume",
          },
        });
      }).pipe(Effect.provide(directoryLayer));

      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      claude.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.fail(
          new ProviderAdapterProcessError({
            provider: CLAUDE_AGENT_DRIVER,
            threadId: input.threadId,
            detail: "No message found with message.uuid of: assistant-99",
          }),
        ),
      );

      const registry = makeAdapterRegistryMock({
        [CLAUDE_AGENT_DRIVER]: claude.adapter,
      });
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.sendTurn({
          threadId,
          input: "resume without stale Claude cursor",
          attachments: [],
        });
      }).pipe(Effect.provide(providerLayer));

      assert.equal(claude.startSession.mock.calls.length, 2);
      assert.deepEqual(claude.startSession.mock.calls[0]?.[0].resumeCursor, staleResumeCursor);
      assert.equal("resumeCursor" in (claude.startSession.mock.calls[1]?.[0] ?? {}), false);
      assert.equal(claude.sendTurn.mock.calls.length, 1);

      const persisted = yield* Effect.gen(function* () {
        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        return yield* runtimeRepository.getByThreadId({ threadId });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persisted), true);
      if (Option.isSome(persisted)) {
        assert.notDeepEqual(persisted.value.resumeCursor, staleResumeCursor);
      }

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses persisted cwd when startSession resumes a claude session without cwd input",
    () =>
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-cwd-"));
        const dbPath = path.join(tempDir, "orchestration.sqlite");
        const persistenceLayer = makeSqlitePersistenceLive(dbPath);
        const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
          Layer.provide(persistenceLayer),
        );

        const firstClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const firstRegistry = makeAdapterRegistryMock({
          [ProviderDriverKind.make("claudeAgent")]: firstClaude.adapter,
        });
        const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provide(runtimeRepositoryLayer),
        );
        const firstProviderLayer = makeProviderServiceLive().pipe(
          Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
          Layer.provide(firstDirectoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        const initial = yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          return yield* provider.startSession(asThreadId("thread-claude-cwd"), {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: asThreadId("thread-claude-cwd"),
            cwd: "/tmp/project-claude-cwd",
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(firstProviderLayer));

        const secondClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const secondRegistry = makeAdapterRegistryMock({
          [ProviderDriverKind.make("claudeAgent")]: secondClaude.adapter,
        });
        const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provide(runtimeRepositoryLayer),
        );
        const secondProviderLayer = makeProviderServiceLive().pipe(
          Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
          Layer.provide(secondDirectoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        secondClaude.startSession.mockClear();

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.startSession(initial.threadId, {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: initial.threadId,
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(secondProviderLayer));

        assert.equal(secondClaude.startSession.mock.calls.length, 1);
        const resumedStartInput = secondClaude.startSession.mock.calls[0]?.[0];
        assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
        if (resumedStartInput && typeof resumedStartInput === "object") {
          const startPayload = resumedStartInput as {
            provider?: string;
            cwd?: string;
            resumeCursor?: unknown;
            threadId?: string;
          };
          assert.equal(startPayload.provider, "claudeAgent");
          assert.equal(startPayload.cwd, "/tmp/project-claude-cwd");
          assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
          assert.equal(startPayload.threadId, initial.threadId);
        }

        fs.rmSync(tempDir, { recursive: true, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const fanout = makeProviderServiceLayer();
fanout.layer("ProviderServiceLive fanout", (it) => {
  beforeEach(fanout.reset);

  it.effect("keeps a pending successor through an old bare exit and a reaper sweep", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const sql = yield* SqlClient.SqlClient;
      const repository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("successor-awaiting-native-id");
      const requestedAt = "2026-01-01T00:00:00.000Z";
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "approval-required",
      });
      yield* sql`INSERT INTO projection_thread_sessions(thread_id, status, provider_name, updated_at)
        VALUES (${threadId}, 'starting', 'codex', ${requestedAt})`;
      yield* sql`INSERT INTO projection_turns(thread_id, state, pending_message_id, requested_at, checkpoint_files_json)
        VALUES (${threadId}, 'pending', 'pending-successor', ${requestedAt}, '[]')`;
      const started = yield* Deferred.make<void>();
      const ack = yield* Deferred.make<void>();
      const turnId = asTurnId("new-turn");
      fanout.codex.sendTurn.mockImplementationOnce(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(ack)),
          Effect.as({ threadId, turnId }),
        ),
      );
      const sending = yield* provider.sendTurn({ threadId, input: "new" }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const consumer = yield* provider.streamEvents.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* advanceTestClock(50);
      fanout.codex.emit({
        type: "session.exited",
        eventId: asEventId("old-bare-exit"),
        provider: CODEX_DRIVER,
        createdAt: "2026-01-01T00:00:10.000Z",
        threadId,
        payload: {},
      });
      yield* Fiber.join(consumer);
      yield* reconcileStoppedRuntimeSessions;
      const [session] =
        yield* sql`SELECT status FROM projection_thread_sessions WHERE thread_id = ${threadId}`;
      const [pending] =
        yield* sql`SELECT state FROM projection_turns WHERE thread_id = ${threadId}`;
      assert.equal(session?.status, "starting");
      assert.equal(pending?.state, "pending");
      assert.notEqual(
        Option.getOrThrow(yield* repository.getByThreadId({ threadId })).status,
        "stopped",
      );
      yield* Deferred.succeed(ack, undefined);
      assert.equal((yield* Fiber.join(sending)).turnId, turnId);
    }),
  );

  it.effect("persists stopped runtime state when the active adapter turn exits", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("thread-session-exited");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });

      const turn = yield* provider.sendTurn({
        threadId: session.threadId,
        input: "before exit",
        attachments: [],
      });
      yield* advanceTestClock(50);

      fanout.codex.emit({
        type: "session.exited",
        eventId: asEventId("evt-session-exited"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:10.000Z",
        threadId: session.threadId,
        turnId: turn.turnId,
        payload: {
          reason: "Codex App Server exited with code 1.",
        },
      });
      yield* advanceTestClock(50);

      const persisted = yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
      assert.equal(Option.isSome(persisted), true);
      if (Option.isNone(persisted)) {
        return;
      }

      assert.equal(persisted.value.status, "stopped");
      const runtimePayload = persisted.value.runtimePayload as Record<string, unknown>;
      assert.equal(runtimePayload.activeTurnId, null);
      assert.equal(runtimePayload.lastRuntimeEvent, "session.exited");
      assert.equal(runtimePayload.lastRuntimeEventAt, "2026-01-01T00:00:10.000Z");
    }),
  );

  for (const eventType of ["session.exited", "turn.completed", "turn.aborted"] as const) {
    it.effect(`fences ${eventType} against the current runtime binding`, () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        const currentTurnId = asTurnId("turn-current");
        const staleTurnId = asTurnId("turn-retired");
        const eventTime = "2026-01-01T00:00:10.000Z";
        const fixtures = [
          { name: "older-turn", eventTurnId: staleTurnId },
          { name: "untagged-active" },
          { name: "different-instance", instance: ProviderInstanceId.make("codex_successor") },
          {
            name: "different-driver",
            driver: CLAUDE_AGENT_DRIVER,
            instance: claudeAgentInstanceId,
          },
          { name: "missing-binding", missing: true },
          { name: "legacy-owner", instance: null, applied: true },
          { name: "untagged-idle", idle: true, applied: eventType !== "session.exited" },
          ...(eventType === "session.exited"
            ? [{ name: "stale-during-start", idle: true, eventTurnId: staleTurnId }]
            : []),
        ];
        const consumer = yield* provider.streamEvents.pipe(
          Stream.take(fixtures.length),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* advanceTestClock(50);

        const emitAndRead = yield* Effect.forEach(fixtures, (fixture) =>
          Effect.gen(function* () {
            const threadId = asThreadId(`thread-${eventType}-${fixture.name}`);
            const eventId = asEventId(`event-${eventType}-${fixture.name}`);
            if (!fixture.missing) {
              yield* runtimeRepository.upsert({
                threadId,
                providerName: fixture.driver ?? CODEX_DRIVER,
                providerInstanceId:
                  fixture.instance === undefined ? codexInstanceId : fixture.instance,
                adapterKey: "existing-adapter",
                runtimeMode: "approval-required",
                status: "running",
                lastSeenAt: "2026-01-01T00:00:05.000Z",
                resumeCursor: { opaque: "preserve-current-cursor" },
                runtimePayload: {
                  activeTurnId: fixture.idle ? null : currentTurnId,
                  lastError: "previous error",
                  modelSelection: { model: "current model" },
                },
              });
            }
            const before = yield* runtimeRepository.getByThreadId({ threadId });
            fanout.codex.emit({
              type: eventType,
              eventId,
              provider: CODEX_DRIVER,
              createdAt: eventTime,
              threadId,
              ...(fixture.name === "untagged-active" || fixture.name === "untagged-idle"
                ? {}
                : { turnId: fixture.eventTurnId ?? currentTurnId }),
              ...(eventType === "turn.completed" ? { payload: { state: "completed" } } : {}),
            });
            return { fixture, before, eventId, threadId };
          }),
        );

        const events = yield* Fiber.join(consumer);
        assert.deepEqual(
          Array.from(events, (event) => event.eventId),
          emitAndRead.map(({ eventId }) => eventId),
        );
        for (const { fixture, before, threadId } of emitAndRead) {
          const after = yield* runtimeRepository.getByThreadId({ threadId });
          if (!fixture.applied) {
            assert.deepEqual(after, before, fixture.name);
            continue;
          }
          const persisted = Option.getOrThrow(after);
          assert.equal(persisted.providerInstanceId, codexInstanceId);
          assert.equal(persisted.status, eventType === "session.exited" ? "stopped" : "running");
          assert.equal(persisted.adapterKey, "existing-adapter");
          assert.equal(persisted.runtimeMode, "approval-required");
          assert.deepEqual(persisted.resumeCursor, { opaque: "preserve-current-cursor" });
          assert.deepInclude(persisted.runtimePayload as Record<string, unknown>, {
            activeTurnId: null,
            lastError: eventType === "turn.aborted" ? "Turn aborted" : null,
            lastRuntimeEvent: eventType,
            lastRuntimeEventAt: eventTime,
            modelSelection: { model: "current model" },
          });
        }
      }),
    );
  }

  it.effect("fans out adapter turn completion events", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const eventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Ref.update(eventsRef, (current) => [...current, event]),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(50);

      const completedEvent: LegacyProviderRuntimeEvent = {
        type: "turn.completed",
        eventId: asEventId("evt-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      };

      fanout.codex.emit(completedEvent);
      yield* advanceTestClock(50);

      const events = yield* Ref.get(eventsRef);
      yield* Fiber.interrupt(consumer);

      assert.equal(
        events.some((entry) => entry.type === "turn.completed"),
        true,
      );
      assert.equal(
        events.some(
          (entry) =>
            entry.type === "turn.completed" && entry.providerInstanceId === codexInstanceId,
        ),
        true,
      );
    }),
  );

  it.effect("fans out canonical runtime events in emission order", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-seq"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-seq"),
        runtimeMode: "full-access",
      });

      const receivedRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) => Ref.update(receivedRef, (current) => [...current, event])),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      fanout.codex.emit({
        type: "tool.started",
        eventId: asEventId("evt-seq-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "tool.completed",
        eventId: asEventId("evt-seq-2"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-seq-3"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });

      yield* Fiber.join(consumer);
      const received = yield* Ref.get(receivedRef);
      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-seq-1"), asEventId("evt-seq-2"), asEventId("evt-seq-3")],
      );
    }),
  );

  it.effect("keeps subscriber delivery ordered and isolates failing subscribers", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const receivedByHealthy: string[] = [];
      const expectedEventIds = new Set<string>(["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"]);
      const healthyFiber = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            receivedByHealthy.push(event.eventId);
          }),
        ),
        Effect.forkChild,
      );
      const failingFiber = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runForEach(() => Effect.fail("listener crash")),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      const events: ReadonlyArray<LegacyProviderRuntimeEvent> = [
        {
          type: "tool.completed",
          eventId: asEventId("evt-ordered-1"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          toolKind: "command",
          title: "Ran command",
          detail: "echo one",
        },
        {
          type: "message.delta",
          eventId: asEventId("evt-ordered-2"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          delta: "hello",
        },
        {
          type: "turn.completed",
          eventId: asEventId("evt-ordered-3"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          status: "completed",
        },
      ];

      for (const event of events) {
        fanout.codex.emit(event);
      }
      const failingResult = yield* Effect.result(Fiber.join(failingFiber));
      assert.equal(failingResult._tag, "Failure");
      yield* Fiber.join(healthyFiber);

      assert.deepEqual(
        receivedByHealthy.filter((eventId) => expectedEventIds.has(eventId)).slice(0, 3),
        ["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"],
      );
    }),
  );

  it.effect("continues adapter event fanout after one malformed source event", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-fanout-resilience"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-fanout-resilience"),
        runtimeMode: "full-access",
      });

      const receivedRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Ref.update(receivedRef, (current) => [...current, event]),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(50);

      // This event carries a conflicting providerInstanceId for the adapter
      // that emitted it. It must be logged and discarded, not allowed to kill
      // the adapter subscription for future valid events from the same session.
      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-fanout-malformed"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex-other"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      } as unknown as LegacyProviderRuntimeEvent);

      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-fanout-valid-after-malformed"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });
      yield* advanceTestClock(50);

      const received = yield* Ref.get(receivedRef);
      yield* Fiber.interrupt(consumer);

      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-fanout-valid-after-malformed")],
      );
    }),
  );

  it.effect("restarts a current adapter event subscription after the stream ends", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-stream-restart"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-stream-restart"),
        runtimeMode: "full-access",
      });

      const receivedFiber = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      fanout.codex.replaceEventStream();
      yield* advanceTestClock(600);

      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-after-stream-restart"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });

      const received = Array.from(yield* Fiber.join(receivedFiber));
      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-after-stream-restart")],
      );
    }),
  );

  it.effect("records provider metrics with the routed provider label", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-metrics"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-metrics"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      yield* provider.interruptTurn({ threadId: session.threadId });
      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-1"),
        decision: "accept",
      });
      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-2"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 1,
      });
      yield* provider.stopSession({ threadId: session.threadId });

      const snapshots = yield* Metric.snapshot;

      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "interrupt",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "approval-response",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "user-input-response",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "rollback",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_sessions_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "stop",
          outcome: "success",
        }),
        true,
      );
    }),
  );

  it.effect(
    "records sendTurn metrics with the resolved provider when modelSelection is omitted",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;

        const session = yield* provider.startSession(asThreadId("thread-send-metrics"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-send-metrics"),
          cwd: "/tmp/project-send-metrics",
          runtimeMode: "full-access",
        });

        yield* provider.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        const snapshots = yield* Metric.snapshot;

        assert.equal(
          hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
            outcome: "success",
          }),
          true,
        );
        assert.equal(
          hasMetricSnapshot(snapshots, "t3_provider_turn_duration", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
          }),
          true,
        );
      }),
  );
});

const validation = makeProviderServiceLayer();
validation.layer("ProviderServiceLive validation", (it) => {
  beforeEach(validation.reset);

  it.effect("rejects session starts without an explicit provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      validation.codex.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-missing-instance-id"), {
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-missing-instance-id"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(failure.issue, "Provider instance id is required for provider 'codex'.");
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("rejects mismatched provider kind and provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      validation.codex.startSession.mockClear();
      validation.claude.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-instance-mismatch"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-instance-mismatch"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(
        failure.issue,
        "Provider instance 'claudeAgent' belongs to driver 'claudeAgent', not 'codex'.",
      );
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
      assert.equal(validation.claude.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("returns ProviderValidationError for invalid input payloads", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const failure = yield* Effect.result(
        provider.startSession(asThreadId("thread-validation"), {
          threadId: asThreadId("thread-validation"),
          provider: "invalid-provider",
          runtimeMode: "full-access",
        } as never),
      );

      assert.equal(failure._tag, "Failure");
      if (failure._tag !== "Failure") {
        return;
      }
      assert.equal(failure.failure._tag, "ProviderValidationError");
      if (failure.failure._tag !== "ProviderValidationError") {
        return;
      }
      assert.equal(failure.failure.operation, "ProviderService.startSession");
      assert.equal(failure.failure.issue.includes("invalid-provider"), true);
    }),
  );

  it.effect("accepts startSession when adapter has not emitted provider thread id yet", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      validation.codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.sync(() => {
          const now = "2026-01-01T00:00:00.000Z";
          return {
            provider: ProviderDriverKind.make("codex"),
            status: "ready",
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            cwd: input.cwd ?? process.cwd(),
            createdAt: now,
            updatedAt: now,
          } satisfies ProviderSession;
        }),
      );

      const session = yield* provider.startSession(asThreadId("thread-missing"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-missing"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, asThreadId("thread-missing"));

      const runtime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runtime), true);
      if (Option.isSome(runtime)) {
        assert.equal(runtime.value.threadId, session.threadId);
      }
    }),
  );
});
