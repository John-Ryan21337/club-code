// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as waitForEventLoopTurn } from "node:timers/promises";

import {
  type GetThreadAgentConversationsInput,
  type OrchestrationCommand,
  OrchestrationReadModel,
  ProviderDriverKind,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderInstanceId,
} from "@cafecode/contracts";
import {
  ApprovalRequestId,
  RuntimeRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  ProjectId,
  ProviderItemId,
  RuntimeItemId,
  type ServerSettings,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import {
  attachProviderDaemonRuntimeEventCursor,
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
} from "../../providerDaemon/ProviderDaemonRuntimeCursor.ts";
import * as ingestionProgress from "../../providerDaemon/ProviderRuntimeIngestionProgress.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionLive } from "./ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBusLive } from "./RuntimeReceiptBus.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";

function makeTestServerSettingsLayer(overrides: Partial<ServerSettings> = {}) {
  return ServerSettingsService.layerTest(overrides);
}

const RepositoryIdentityResolverTest = Layer.succeed(RepositoryIdentityResolver, {
  resolve: (cwd: string) =>
    Effect.succeed({
      canonicalKey: "github.com/cafecode/runtime-ingestion-test",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/cafecode/runtime-ingestion-test.git",
      },
      rootPath: cwd,
      displayName: "cafecode/runtime-ingestion-test",
      provider: "github" as const,
      owner: "cafecode",
      name: "runtime-ingestion-test",
    }),
});

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asItemId = (value: string): ProviderItemId => ProviderItemId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderRuntimeEvent["provider"];
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

type LegacyTurnCompletedEvent = LegacyProviderRuntimeEvent & {
  readonly type: "turn.completed";
  readonly payload?: undefined;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly errorMessage?: string | undefined;
};

function isLegacyTurnCompletedEvent(
  event: LegacyProviderRuntimeEvent,
): event is LegacyTurnCompletedEvent {
  return (
    event.type === "turn.completed" &&
    event.payload === undefined &&
    typeof event.status === "string"
  );
}

function createProviderServiceHarness(
  observeRuntimeEvent?: (event: ProviderRuntimeEvent) => Effect.Effect<void>,
  observeSessionInventoryRead?: Effect.Effect<void>,
  sessionInventoryAvailable = () => true,
) {
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
  const runtimeSessions: ProviderSession[] = [];
  let sessionInventoryReads = 0;
  const readSessions = Effect.sync(() => {
    sessionInventoryReads += 1;
    return [...runtimeSessions];
  });

  const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
  const service: ProviderServiceShape = {
    startSession: () => unsupported(),
    sendTurn: () => unsupported(),
    steerTurn: () => unsupported(),
    interruptTurn: () => unsupported(),
    respondToRequest: () => unsupported(),
    respondToUserInput: () => unsupported(),
    stopSession: () => unsupported(),
    restartProviderRuntime: () => unsupported(),
    listSessions: () => readSessions,
    listSessionsInventory: () =>
      readSessions.pipe(
        Effect.tap(() => observeSessionInventoryRead ?? Effect.void),
        Effect.map((sessions) => ({ available: sessionInventoryAvailable(), sessions })),
      ),
    getCapabilities: () =>
      Effect.succeed({ sessionModelSwitch: "in-session", liveSteer: "unsupported" }),
    getInstanceInfo: (instanceId) => {
      const driverKind = ProviderDriverKind.make(String(instanceId));
      return Effect.succeed({
        instanceId,
        driverKind,
        displayName: undefined,
        enabled: true,
        continuationIdentity: {
          driverKind,
          continuationKey: `${driverKind}:instance:${instanceId}`,
        },
      });
    },
    rollbackConversation: () => unsupported(),
    get streamEvents() {
      const events = Stream.fromPubSub(runtimeEventPubSub);
      return observeRuntimeEvent === undefined
        ? events
        : events.pipe(Stream.rechunk(1), Stream.tap(observeRuntimeEvent));
    },
  };

  const setSession = (session: ProviderSession): void => {
    const existingIndex = runtimeSessions.findIndex((entry) => entry.threadId === session.threadId);
    if (existingIndex >= 0) {
      runtimeSessions[existingIndex] = session;
      return;
    }
    runtimeSessions.push(session);
  };

  const normalizeLegacyEvent = (event: LegacyProviderRuntimeEvent): ProviderRuntimeEvent => {
    if (isLegacyTurnCompletedEvent(event)) {
      const normalized: Extract<ProviderRuntimeEvent, { type: "turn.completed" }> = {
        ...(event as Omit<Extract<ProviderRuntimeEvent, { type: "turn.completed" }>, "payload">),
        payload: {
          state: event.status,
          ...(typeof event.errorMessage === "string" ? { errorMessage: event.errorMessage } : {}),
        },
      };
      return normalized;
    }

    return event as ProviderRuntimeEvent;
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, normalizeLegacyEvent(event)));
  };

  return {
    service,
    emit,
    setSession,
    countSessionInventoryReads: () => sessionInventoryReads,
  };
}

type ProviderRuntimeTestReadModel = OrchestrationReadModel;
type ProviderRuntimeTestThread = ProviderRuntimeTestReadModel["threads"][number];
type ProviderRuntimeTestMessage = ProviderRuntimeTestThread["messages"][number];
type ProviderRuntimeTestProposedPlan = ProviderRuntimeTestThread["proposedPlans"][number];
type ProviderRuntimeTestActivity = ProviderRuntimeTestThread["activities"][number];
type ProviderRuntimeTestCheckpoint = ProviderRuntimeTestThread["checkpoints"][number];
type ThreadShellRead = ReturnType<ProjectionSnapshotQueryShape["getThreadShellById"]>;

async function waitForThread(
  readModel: () => Promise<ProviderRuntimeTestReadModel>,
  predicate: (thread: ProviderRuntimeTestThread) => boolean,
  timeoutMs = 2000,
  threadId: ThreadId = asThreadId("thread-1"),
) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const snapshot = await readModel();
    const thread = snapshot.threads.find((entry) => entry.id === threadId);
    if (thread && predicate(thread)) {
      return thread;
    }
    if (performance.now() >= deadline) {
      throw new Error("Timed out waiting for thread state");
    }
    // Projection work may cross a Node I/O boundary. Yield one macrotask without recursively
    // spinning Effect fibers, while retaining the timeout only as a failure guard.
    await waitForEventLoopTurn();
  }
}

describe("ProviderRuntimeIngestion", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderRuntimeIngestionService
    | ProjectionSnapshotQuery
    | RuntimeReceiptBus,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function stopHarness() {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  }

  afterEach(async () => {
    await stopHarness();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(options?: {
    serverSettings?: Partial<ServerSettings>;
    deferIngestionStart?: boolean;
    persistence?: typeof SqlitePersistenceMemory;
    observeRuntimeEvent?: (event: ProviderRuntimeEvent) => Effect.Effect<void>;
    observeSessionInventoryRead?: Effect.Effect<void>;
    sessionInventoryAvailable?: () => boolean;
    wrapThreadShellRead?: (read: ThreadShellRead) => ThreadShellRead;
    /**
     * Fail specific orchestration commands so a test can prove that derived,
     * best-effort writes cannot strand the terminal turn session write.
     */
    beforeDispatch?: (command: OrchestrationCommand) => Effect.Effect<void>;
    failDispatch?: (command: OrchestrationCommand) => boolean;
    afterDispatch?: (command: OrchestrationCommand) => Effect.Effect<void>;
  }) {
    const workspaceRoot = makeTempDir("t3-provider-project-");
    fs.mkdirSync(path.join(workspaceRoot, ".git"));
    const provider = createProviderServiceHarness(
      options?.observeRuntimeEvent,
      options?.observeSessionInventoryRead,
      options?.sessionInventoryAvailable,
    );
    const persistence = options?.persistence ?? SqlitePersistenceMemory;
    const baseOrchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(persistence),
    );
    const failDispatch = options?.failDispatch;
    const rejectedCommands: Array<OrchestrationCommand> = [];
    const orchestrationLayer =
      failDispatch === undefined && !options?.beforeDispatch && !options?.afterDispatch
        ? baseOrchestrationLayer
        : Layer.effect(
            OrchestrationEngineService,
            Effect.gen(function* () {
              const inner = yield* OrchestrationEngineService;
              return {
                ...inner,
                dispatch: (command: OrchestrationCommand) => {
                  if (!failDispatch?.(command)) {
                    return (options?.beforeDispatch?.(command) ?? Effect.void).pipe(
                      Effect.andThen(inner.dispatch(command)),
                      Effect.ensuring(options?.afterDispatch?.(command) ?? Effect.void),
                    );
                  }
                  rejectedCommands.push(command);
                  return Effect.die(
                    new Error(`Test rejected orchestration command '${command.type}'.`),
                  );
                },
              };
            }),
          ).pipe(Layer.provide(baseOrchestrationLayer));
    const baseProjectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(persistence),
    );
    const wrapThreadShellRead = options?.wrapThreadShellRead;
    const projectionSnapshotLayer =
      wrapThreadShellRead === undefined
        ? baseProjectionSnapshotLayer
        : Layer.effect(
            ProjectionSnapshotQuery,
            Effect.gen(function* () {
              const inner = yield* ProjectionSnapshotQuery;
              return {
                ...inner,
                getThreadShellById: (threadId: ThreadId) =>
                  wrapThreadShellRead(inner.getThreadShellById(threadId)),
              };
            }),
          ).pipe(Layer.provide(baseProjectionSnapshotLayer));
    const layer = ProviderRuntimeIngestionLive.pipe(
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(persistence),
      Layer.provideMerge(RuntimeReceiptBusLive),
      Layer.provideMerge(Layer.succeed(ProviderService, provider.service)),
      Layer.provideMerge(makeTestServerSettingsLayer(options?.serverSettings)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(NodeServices.layer),
    );
    const harnessRuntime = ManagedRuntime.make(layer);
    runtime = harnessRuntime;
    const engine = await harnessRuntime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const ingestion = await runtime.runPromise(Effect.service(ProviderRuntimeIngestionService));
    const receiptBus = await runtime.runPromise(Effect.service(RuntimeReceiptBus));
    const ingestionScope = await Effect.runPromise(Scope.make("sequential"));
    scope = ingestionScope;
    const start = () => Effect.runPromise(ingestion.start().pipe(Scope.provide(ingestionScope)));
    if (!options?.deferIngestionStart) await start();
    const drain = () => Effect.runPromise(ingestion.drain);

    const createdAt = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-provider-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    provider.setSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      createdAt,
      updatedAt: createdAt,
    });

    return {
      engine,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      readAgentConversations: (input: GetThreadAgentConversationsInput) =>
        Effect.runPromise(snapshotQuery.getThreadAgentConversations(input)),
      emit: provider.emit,
      setProviderSession: provider.setSession,
      countSessionInventoryReads: provider.countSessionInventoryReads,
      receiptBus,
      run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient | ServerSettingsService>) =>
        harnessRuntime.runPromise(effect),
      rejectedCommands,
      drain,
      start,
    };
  }

  it.each([
    "empty",
    "contiguous",
    "successor-binding",
    "competing-terminal",
    "inventory-unavailable",
    "legacy-default-settings",
    "same-turn-start-after-abort",
    "same-turn-start-ambiguous-time",
    "aggregate-reopen",
    "aggregate-completion-deferred",
    "rollout-changed-after-inventory",
    "streaming-tail",
    "buffered-tail",
    "pending-plan",
    "staged-plan",
    "unconsumed-tail",
    "previous-turn-failure",
    "unknown-turn-failure",
    "current-turn-failure",
  ] as const)(
    "uses exact native interruption evidence with %s journal or binding state",
    async (scenario) => {
      const homePath = makeTempDir("t3-codex-interruption-home-");
      const directory = path.join(homePath, "sessions", "2026", "01", "01");
      fs.mkdirSync(directory, { recursive: true });
      const createdAt = "2026-01-01T00:01:00.000Z";
      const completedAt = "2026-01-01T00:02:00.000Z";
      const created = Date.parse("2026-01-01T00:00:00.000Z").toString(16).padStart(12, "0");
      const sessionId = created.slice(0, 8) + "-" + created.slice(8) + "-7000-8000-0123456789ab";
      const threadId = ThreadId.make("restart-recovery-thread");
      const turnId = TurnId.make("restart-recovery-turn");
      const previousTurnId = TurnId.make("restart-recovery-previous-turn");
      const previousStartedAt = "2026-01-01T00:00:10.000Z";
      const previousCompletedAt = "2026-01-01T00:00:20.000Z";
      const previousFailure = scenario === "previous-turn-failure";
      const streamingTail = scenario === "streaming-tail";
      const bufferedTail = scenario === "buffered-tail";
      const withTail = streamingTail || bufferedTail;
      const itemId = RuntimeItemId.make("restart-recovery-item");
      const messageId = MessageId.make(
        withTail ? "assistant:" + itemId : "restart-recovery-message",
      );
      const legacy = scenario === "legacy-default-settings";
      const instanceId = ProviderInstanceId.make(legacy ? "codex" : "restart-recovery-codex");
      const driver = ProviderDriverKind.make("codex");
      const deltaEvents: ProviderRuntimeEvent[] = ["Hello", " world"].map((delta, index) => ({
        type: "content.delta",
        eventId: asEventId("restart-recovery-tail-" + index),
        threadId,
        turnId,
        provider: driver,
        providerInstanceId: instanceId,
        itemId,
        createdAt,
        payload: { streamKind: "assistant_text", delta },
      }));
      const pendingPlan: ProviderRuntimeEvent = {
        ...deltaEvents[0]!,
        type: "turn.proposed.delta",
        eventId: asEventId("restart-recovery-proposal"),
        payload: { delta: "Unresolved proposal" },
      };
      const record = (type: string, payload: Record<string, unknown>) =>
        JSON.stringify({ timestamp: completedAt, type, payload });
      const rollout = path.join(directory, `rollout-2026-01-01T00-00-00-${sessionId}.jsonl`);
      fs.writeFileSync(
        rollout,
        [
          record("session_meta", { id: sessionId, timestamp: "2026-01-01T00:00:00.000Z" }),
          record("event_msg", { type: "task_started", turn_id: turnId }),
          record("event_msg", { type: "turn_aborted", turn_id: turnId, reason: "interrupted" }),
          record("event_msg", { type: "item_completed", turn_id: turnId }),
          "",
        ].join("\n"),
      );
      let guardReached = false;
      let inventoryReads = 0;
      const nextCursor = JSON.stringify({ threadId: "successor-native-session" });
      const harness = await createHarness({
        deferIngestionStart: true,
        sessionInventoryAvailable: () => scenario !== "inventory-unavailable",
        observeSessionInventoryRead: Effect.sync(() => {
          inventoryReads++;
          if (scenario === "rollout-changed-after-inventory" && inventoryReads === 2) {
            fs.appendFileSync(
              rollout,
              record("event_msg", {
                type: "task_started",
                turn_id: "successor-native-turn",
              }) + "\n",
            );
          }
        }),
        afterDispatch: (command) =>
          Effect.sync(() => {
            if (
              command.type === "thread.session.reconcile-terminal" &&
              command.expectedCodexInterruption
            ) {
              guardReached = true;
            }
          }),
        serverSettings: legacy
          ? {
              providers: {
                ...DEFAULT_SERVER_SETTINGS.providers,
                codex: { ...DEFAULT_SERVER_SETTINGS.providers.codex, homePath },
              },
            }
          : {
              enableAssistantStreaming: !bufferedTail,
              providerInstances: { [instanceId]: { driver, enabled: true, config: { homePath } } },
            },
        beforeDispatch: (command) =>
          Effect.gen(function* () {
            if (
              command.type !== "thread.session.reconcile-terminal" ||
              !command.expectedCodexInterruption
            )
              return;
            if (scenario === "unconsumed-tail") {
              yield* Effect.promise(() =>
                harness.run(
                  Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
                    VALUES ('provider-daemon', ${createdAt}, ${JSON.stringify(deltaEvents[0])})`;
                  }),
                ),
              );
            }
            if (scenario === "current-turn-failure") {
              yield* Effect.promise(() =>
                harness.run(
                  Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`INSERT INTO provider_projection_failures (cursor, owner_key, event_json)
                    VALUES (1, 'provider-projection-failure', ${JSON.stringify(deltaEvents[0])})`;
                  }),
                ),
              );
            }
            if (scenario === "successor-binding") {
              yield* Effect.promise(() =>
                harness.run(
                  Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`UPDATE provider_session_runtime SET resume_cursor_json = ${nextCursor}
                WHERE thread_id = ${threadId}`;
                  }),
                ),
              );
            }
            const newStart =
              scenario === "same-turn-start-after-abort" ||
              scenario === "same-turn-start-ambiguous-time" ||
              scenario === "aggregate-reopen";
            if (
              scenario === "competing-terminal" ||
              scenario === "contiguous" ||
              scenario === "aggregate-completion-deferred" ||
              newStart
            ) {
              const event = {
                type: newStart
                  ? "turn.started"
                  : scenario === "aggregate-completion-deferred"
                    ? "runtime.warning"
                    : "turn.completed",
                eventId: "new-journal-event",
                threadId: scenario === "contiguous" ? "unrelated-thread" : threadId,
                provider: driver,
                providerInstanceId: instanceId,
                turnId,
                createdAt:
                  scenario === "same-turn-start-ambiguous-time"
                    ? "2026-01-01"
                    : scenario === "aggregate-reopen" ||
                        scenario === "aggregate-completion-deferred"
                      ? createdAt
                      : completedAt,
                raw:
                  scenario === "aggregate-reopen"
                    ? { method: "codex.aggregateTurn/reopened" }
                    : scenario === "aggregate-completion-deferred"
                      ? { method: "codex.aggregateTurn/completionDeferred" }
                      : undefined,
                payload: { state: "completed" },
              };
              yield* Effect.promise(() =>
                harness.run(
                  Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
                VALUES ('provider-daemon', ${completedAt}, ${JSON.stringify(event)})`;
                  }),
                ),
              );
            }
          }),
      });
      const dispatch = (command: OrchestrationCommand) =>
        Effect.runPromise(harness.engine.dispatch(command));
      await dispatch({
        type: "thread.create",
        commandId: CommandId.make("restart-recovery-create"),
        threadId,
        projectId: ProjectId.make("project-1"),
        title: "Restart recovery",
        modelSelection: { instanceId, model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      await dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("restart-recovery-running"),
        threadId,
        session: {
          threadId,
          providerName: "codex",
          providerInstanceId: instanceId,
          status: "running",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      });
      if (!withTail) {
        await dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("restart-recovery-delta"),
          threadId,
          turnId,
          messageId,
          delta: "Already streamed",
          createdAt,
        });
      }
      const resumeCursor = JSON.stringify({ threadId: sessionId });
      const runtimePayload = JSON.stringify({
        activeTurnId: turnId,
        runtimeOwnerId: "00000000-0000-4000-8000-0123456789ab",
        runtimeOwnerPid: 2_147_483_647,
        runtimeOwnerStartedAt: createdAt,
        runtimeOwnerHeartbeatAt: createdAt,
      });
      await harness.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, status, adapter_key,
          runtime_payload_json, resume_cursor_json, last_seen_at
        ) VALUES (
          ${threadId}, 'codex', ${instanceId}, 'running', 'codex',
          ${runtimePayload}, ${resumeCursor}, ${createdAt}
        )`;
          if (withTail || scenario === "pending-plan") {
            for (const event of withTail ? deltaEvents : [pendingPlan]) {
              yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
              VALUES ('provider-daemon', ${createdAt}, ${JSON.stringify(event)})`;
            }
          }
          if (previousFailure) {
            yield* sql`INSERT INTO projection_turns (thread_id, turn_id, state, requested_at,
              started_at, completed_at, checkpoint_files_json)
              VALUES (${threadId}, ${previousTurnId}, 'completed', ${previousStartedAt},
                ${previousStartedAt}, ${previousCompletedAt}, '[]')`;
          }
          if (previousFailure || scenario === "unknown-turn-failure") {
            const failedDelta = {
              ...deltaEvents[0],
              turnId: previousTurnId,
              createdAt: previousStartedAt,
            };
            yield* sql`INSERT INTO provider_projection_failures (cursor, owner_key, event_json)
            VALUES (1, 'provider-projection-failure', ${JSON.stringify(failedDelta)})`;
          }
          if (scenario === "staged-plan") {
            yield* sql`INSERT INTO provider_pending_plans (plan_id, thread_id, through_cursor, markdown, created_at)
              VALUES ('restart-recovery-staged-plan', ${threadId}, 1, 'Unresolved proposal', ${createdAt})`;
          }
          if (scenario === "contiguous") {
            for (const eventId of ["assistant-one", "assistant-two"]) {
              const event = {
                type: "item.completed",
                eventId,
                threadId,
                turnId,
                provider: driver,
                providerInstanceId: instanceId,
                itemId: "repeated-assistant-item",
                createdAt,
                payload: { itemType: "assistant_message" },
              };
              yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
              VALUES ('provider-daemon', ${createdAt}, ${JSON.stringify(event)})`;
            }
            const originalStart = {
              type: "turn.started",
              eventId: "original-start",
              threadId,
              turnId,
              provider: driver,
              providerInstanceId: instanceId,
              createdAt,
              raw: { method: "turn/started" },
            };
            yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
              VALUES ('provider-daemon', ${createdAt}, ${JSON.stringify(originalStart)})`;
            yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
            VALUES ('provider-daemon-runtime-ingestion', 3, ${createdAt})`;
            yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
            VALUES ('provider-supervisor', ${createdAt}, '{"type":"unrelated supervisor activity"}')`;
          }
        }),
      );
      expect(
        (await harness.readModel()).threads.find((thread) => thread.id === threadId)?.latestTurn
          ?.state,
      ).toBe("running");
      await harness.start();
      await waitForEventLoopTurn();
      if (withTail) {
        for (const [index, event] of deltaEvents.entries()) {
          harness.emit(attachProviderDaemonRuntimeEventCursor(event, index + 1));
        }
        await waitForEventLoopTurn();
        await harness.drain();
        const beforeRecovery = (await harness.readModel()).threads.find(
          (thread) => thread.id === threadId,
        )?.messages;
        expect(beforeRecovery?.map((message) => message.text)).toEqual(
          streamingTail ? ["Hello"] : [],
        );
      }
      if (scenario === "pending-plan") {
        harness.emit(attachProviderDaemonRuntimeEventCursor(pendingPlan, 1));
      }
      const blocked =
        scenario !== "empty" &&
        scenario !== "contiguous" &&
        !legacy &&
        !withTail &&
        !previousFailure;
      if (blocked) {
        if (
          scenario === "inventory-unavailable" ||
          scenario === "rollout-changed-after-inventory" ||
          scenario === "pending-plan" ||
          scenario === "staged-plan" ||
          scenario === "unknown-turn-failure"
        ) {
          await expect
            .poll(() => inventoryReads, { timeout: 10_000 })
            .toBeGreaterThanOrEqual(scenario === "inventory-unavailable" ? 1 : 2);
          // Wait across Node I/O so a late terminal dispatch would be observed.
          await waitForThread(
            harness.readModel,
            (thread) => thread.latestTurn?.state === "interrupted",
            500,
            threadId,
          ).then(
            () => {
              throw new Error("Recovery used superseded evidence");
            },
            (error: unknown) => {
              expect(error).toEqual(new Error("Timed out waiting for thread state"));
            },
          );
          expect(guardReached).toBe(false);
        } else {
          await expect.poll(() => guardReached, { timeout: 10_000 }).toBe(true);
        }
        const unchanged = (await harness.readModel()).threads.find(
          (thread) => thread.id === threadId,
        );
        expect(unchanged?.latestTurn?.state).toBe("running");
        expect(unchanged?.messages[0]?.streaming).toBe(true);
      } else {
        const repaired = await waitForThread(
          harness.readModel,
          (thread) => thread.latestTurn?.state === "interrupted",
          10_000,
          threadId,
        );
        expect(repaired.latestTurn).toMatchObject({ turnId, completedAt, recovered: true });
        expect(repaired.session).toMatchObject({ status: "interrupted", activeTurnId: null });
        expect(repaired.messages).toEqual([
          expect.objectContaining({
            id: messageId,
            text: withTail ? "Hello world" : "Already streamed",
            streaming: false,
          }),
        ]);
      }
      const [binding] = await harness.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ status: string; cursor: string; turnId: string | null }>`
          SELECT status, resume_cursor_json AS cursor, json_extract(runtime_payload_json, '$.activeTurnId') AS turnId
          FROM provider_session_runtime WHERE thread_id = ${threadId}`;
        }),
      );
      expect(binding).toEqual({
        status: blocked ? "running" : "stopped",
        cursor: scenario === "successor-binding" ? nextCursor : resumeCursor,
        turnId: blocked ? turnId : null,
      });
    },
  );

  async function createQueuedBurstHarness(
    fenceEventId: EventId,
    afterThreadShellRead?: (readNumber: number) => Effect.Effect<void>,
  ) {
    const firstReadStarted = Effect.runSync(Deferred.make<void>());
    const resumeFirstRead = Effect.runSync(Deferred.make<void>());
    const prefixQueued = Effect.runSync(Deferred.make<void>());
    let shellReads = 0;
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
      wrapThreadShellRead: (read) =>
        Effect.suspend(() => {
          const readNumber = ++shellReads;
          const beforeRead =
            readNumber === 1
              ? Deferred.succeed(firstReadStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeFirstRead)),
                )
              : Effect.void;
          return beforeRead.pipe(
            Effect.andThen(read),
            Effect.tap(() => afterThreadShellRead?.(readNumber) ?? Effect.void),
          );
        }),
      // The observed stream emits one event per chunk. When it reaches the
      // fence, the serial subscriber has enqueued every preceding event.
      observeRuntimeEvent: (event) =>
        event.eventId === fenceEventId
          ? Deferred.succeed(prefixQueued, undefined).pipe(Effect.asVoid)
          : Effect.void,
    });
    return {
      ...harness,
      waitForFirstRead: () => Effect.runPromise(Deferred.await(firstReadStarted)),
      resumeWithQueuedPrefix: () =>
        Effect.runPromise(
          Deferred.await(prefixQueued).pipe(
            Effect.andThen(Deferred.succeed(resumeFirstRead, undefined)),
          ),
        ),
      getShellReads: () => shellReads,
    };
  }

  function nativeCommandOutput(
    identity: Pick<ProviderRuntimeEvent, "provider" | "providerInstanceId" | "threadId" | "turnId">,
    sequence: number,
    createdAt: string,
  ): ProviderRuntimeEvent {
    const itemId = RuntimeItemId.make("command-output-item");
    const delta = `output ${sequence}\n`;
    return {
      ...identity,
      type: "content.delta",
      eventId: asEventId(`command-output-${sequence}`),
      createdAt,
      itemId,
      payload: { streamKind: "command_output", delta },
      raw: {
        source: "codex.app-server.notification",
        method: "item/commandExecution/outputDelta",
        payload: { threadId: "native-thread", turnId: identity.turnId, itemId, delta },
      },
    };
  }

  it("shares shell reads for bounded command output runs and preserves every cursor and assistant text", async () => {
    const completionId = asEventId("command-burst-completed");
    const harness = await createQueuedBurstHarness(completionId);
    const identity = {
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("command-burst-turn"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    };
    const createdAt = "2026-01-01T00:00:01.000Z";
    const cursorUpdates = vi.spyOn(ingestionProgress, "recordProviderRuntimeIngestionCursor");
    onTestFinished(() => {
      cursorUpdates.mockRestore();
      ingestionProgress.resetProviderRuntimeIngestionCursorForTest();
    });
    let cursor = 0;
    const emit = (event: ProviderRuntimeEvent) =>
      harness.emit(attachProviderDaemonRuntimeEventCursor(event, ++cursor));

    emit({
      ...identity,
      type: "turn.started",
      eventId: asEventId("command-burst-started"),
      createdAt,
      payload: {},
    });
    await harness.waitForFirstRead();

    for (let sequence = 0; sequence < 67; sequence += 1) {
      emit(nativeCommandOutput(identity, sequence, createdAt));
    }
    const assistantPrefix = {
      ...identity,
      type: "content.delta",
      eventId: asEventId("command-burst-assistant-prefix"),
      createdAt,
      itemId: RuntimeItemId.make("command-burst-assistant"),
      payload: { streamKind: "assistant_text", delta: "Final " },
    } satisfies ProviderRuntimeEvent;
    emit(assistantPrefix);
    // A retry of an already processed output is a singleton between assistant
    // deltas. It advances the cursor without reading the thread shell.
    emit(nativeCommandOutput(identity, 0, createdAt));
    emit({
      ...assistantPrefix,
      eventId: asEventId("command-burst-assistant-suffix"),
      payload: { streamKind: "assistant_text", delta: "response" },
    });
    emit(nativeCommandOutput(identity, 67, createdAt));
    emit(nativeCommandOutput(identity, 68, createdAt));
    emit(assistantPrefix);
    emit({
      ...identity,
      type: "turn.completed",
      eventId: completionId,
      createdAt,
      payload: { state: "completed" },
    });

    await harness.resumeWithQueuedPrefix();
    const receipt = await Effect.runPromise(
      harness.receiptBus.awaitTurnIngestionQuiesced(identity),
    );
    await harness.drain();

    // One start, two reads for the first output run across the 64-item limit,
    // two assistant deltas, one read for the later output run, one completion.
    expect(harness.getShellReads()).toBe(7);
    expect(cursorUpdates.mock.calls).toEqual(Array.from({ length: cursor }, (_, i) => [i + 1]));
    expect(receipt.sourceEventId).toBe(completionId);
    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === identity.threadId,
    );
    expect(thread?.session).toMatchObject({ status: "ready", activeTurnId: null });
    expect(thread?.messages.filter((message) => message.turnId === identity.turnId)).toEqual([
      expect.objectContaining({ role: "assistant", text: "Final response", streaming: false }),
    ]);
  });

  it.each(["before", "during"] as const)(
    "repairs an active turn that becomes stale %s the queued command output shell read",
    async (timing) => {
      const completionId = asEventId("command-repair-completed");
      const proofReadFinished = Effect.runSync(Deferred.make<void>());
      const resumeProofRead = Effect.runSync(Deferred.make<void>());
      const harness = await createQueuedBurstHarness(completionId, (readNumber) =>
        timing === "during" && readNumber === 2
          ? Deferred.succeed(proofReadFinished, undefined).pipe(
              Effect.andThen(Deferred.await(resumeProofRead)),
            )
          : Effect.void,
      );
      const identity = {
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("command-repair-turn"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const staleTurnId = asTurnId("command-repair-stale-turn");
      const startedAt = "2026-01-01T00:00:01.000Z";
      const outputAt = "2026-01-01T00:00:03.000Z";
      const completedAt = "2026-01-01T00:00:04.000Z";
      harness.setProviderSession({
        provider: identity.provider,
        providerInstanceId: identity.providerInstanceId,
        threadId: identity.threadId,
        activeTurnId: identity.turnId,
        status: "running",
        runtimeMode: "approval-required",
        createdAt: startedAt,
        updatedAt: outputAt,
      });
      harness.emit({
        ...identity,
        type: "turn.started",
        eventId: asEventId("command-repair-started"),
        turnId: timing === "before" ? staleTurnId : identity.turnId,
        createdAt: startedAt,
        payload: {},
      });
      await harness.waitForFirstRead();
      harness.emit(nativeCommandOutput(identity, 0, outputAt));
      harness.emit(nativeCommandOutput(identity, 1, outputAt));
      harness.emit({
        ...identity,
        type: "turn.completed",
        eventId: completionId,
        createdAt: completedAt,
        payload: { state: "completed" },
      });
      await harness.resumeWithQueuedPrefix();
      if (timing === "during") {
        // The proof query has returned a healthy shell. Change the projection
        // through the same engine an independent command reactor uses before
        // allowing ingestion to use the query result.
        await Effect.runPromise(Deferred.await(proofReadFinished));
        const createdAt = "2026-01-01T00:00:02.000Z";
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("command-repair-replace-active-turn"),
            threadId: identity.threadId,
            session: {
              threadId: identity.threadId,
              providerName: identity.provider,
              providerInstanceId: identity.providerInstanceId,
              status: "running",
              activeTurnId: staleTurnId,
              lastError: null,
              runtimeMode: "approval-required",
              updatedAt: createdAt,
            },
            createdAt,
          }),
        );
        await Effect.runPromise(Deferred.succeed(resumeProofRead, undefined));
      }
      await Effect.runPromise(harness.receiptBus.awaitTurnIngestionQuiesced(identity));
      await harness.drain();

      const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
      expect(
        Array.from(events).flatMap((event) =>
          event.type === "thread.session-set" && event.payload.session.updatedAt >= startedAt
            ? [[event.payload.session.status, event.payload.session.activeTurnId]]
            : [],
        ),
      ).toEqual([
        ...(timing === "during" ? [["running", identity.turnId]] : []),
        ["running", staleTurnId],
        ["running", identity.turnId],
        ["ready", null],
      ]);
    },
  );

  it("maps turn started/completed events into thread session updates", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId: asTurnId("turn-1"),
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === "turn-1",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId: asTurnId("turn-1"),
      payload: {
        state: "failed",
        errorMessage: "turn failed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "turn failed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("turn failed");
  });

  it("keeps an active Codex goal non-idle across provider-owned continuation turns", async () => {
    const harness = await createHarness();
    const startedAt = "2026-01-01T00:00:01.000Z";
    const completedAt = "2026-01-01T00:00:02.000Z";
    const goalCompletedAt = "2026-01-01T00:00:03.000Z";

    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-goal-active"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: startedAt,
      payload: {
        goal: {
          threadId: asThreadId("thread-1"),
          objective: "Finish the proof",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.goal?.status === "active" && thread.session?.status === "starting",
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-goal-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: startedAt,
      turnId: asTurnId("goal-turn-1"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session.activeTurnId === "goal-turn-1",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-goal-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("goal-turn-1"),
      payload: { state: "completed" },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.goal?.status === "active" &&
        thread.session?.status === "starting" &&
        thread.session.activeTurnId === null,
    );

    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-goal-complete"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: goalCompletedAt,
      payload: {
        goal: {
          threadId: asThreadId("thread-1"),
          objective: "Finish the proof",
          status: "complete",
          tokenBudget: null,
          tokensUsed: 512,
          timeUsedSeconds: 2,
          createdAt: startedAt,
          updatedAt: goalCompletedAt,
        },
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.goal?.status === "complete" && entry.session?.status === "ready",
    );
    expect(thread.goal).toMatchObject({
      objective: "Finish the proof",
      status: "complete",
      tokensUsed: 512,
      timeUsedSeconds: 2,
    });
  });

  it("keeps an interrupted Codex goal terminal despite delayed active-goal accounting", async () => {
    const harness = await createHarness();
    const goalCreatedAt = "2026-01-01T00:00:01.000Z";
    const interruptedAt = "2026-01-01T00:00:03.000Z";
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("goal-turn-interrupted");

    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-interrupted-goal-active"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: goalCreatedAt,
      payload: {
        goal: {
          threadId,
          objective: "Continue until stopped",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: goalCreatedAt,
          updatedAt: goalCreatedAt,
        },
      },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.goal?.status === "active" && thread.session?.status === "starting",
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-interrupted-goal-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-interrupted-goal-thread-idle"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: interruptedAt,
      payload: { state: "idle" },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-interrupted-goal-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: interruptedAt,
      turnId,
      payload: { state: "interrupted" },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "interrupted" && thread.session.activeTurnId === null,
    );

    // Codex can emit one final active goal snapshot carrying usage accounting
    // after turn/completed. It must not reopen the explicitly stopped turn.
    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-interrupted-goal-late-accounting"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:03.001Z",
      payload: {
        goal: {
          threadId,
          objective: "Continue until stopped",
          status: "active",
          tokenBudget: null,
          tokensUsed: 1_024,
          timeUsedSeconds: 2,
          createdAt: goalCreatedAt,
          updatedAt: interruptedAt,
        },
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.goal?.tokensUsed === 1_024 &&
        entry.session?.status === "interrupted" &&
        entry.session.activeTurnId === null,
    );
    expect(thread.goal?.status).toBe("active");
    expect(thread.session?.status).toBe("interrupted");

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-interrupted-goal-late-idle"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:03.002Z",
      payload: { state: "idle" },
    });
    const afterLateIdle = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "interrupted" &&
        entry.session.activeTurnId === null &&
        entry.session.updatedAt === "2026-01-01T00:00:03.002Z",
    );
    expect(afterLateIdle.session?.status).toBe("interrupted");
  });

  it("publishes provider turn ingestion quiescence after processing turn completion", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-ingestion-quiesced");
    const awaitingReceipt = runtime!.runPromise(
      harness.receiptBus.awaitTurnIngestionQuiesced({
        threadId: asThreadId("thread-1"),
        turnId,
        provider: ProviderDriverKind.make("codex"),
      }),
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-ingestion-quiesced"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId,
      payload: { state: "completed" },
    });

    const receipt = await awaitingReceipt;
    expect(receipt.sourceEventId).toBe("evt-turn-completed-ingestion-quiesced");

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(thread.session?.status).toBe("ready");
  });

  it("projects completion only after buffered assistant output is finalized", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-completion-after-final-text");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-final-text"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-buffered-final-text"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId,
      itemId: asItemId("item-buffered-final-text"),
      payload: {
        streamKind: "assistant_text",
        delta: "Final response",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-after-final-text"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId,
      payload: { state: "completed" },
    });

    const completedThread = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.turnId === turnId && message.text === "Final response" && !message.streaming,
        ),
    );
    const finalMessage = completedThread.messages.find(
      (message: ProviderRuntimeTestMessage) =>
        message.turnId === turnId && message.text === "Final response" && !message.streaming,
    );
    expect(finalMessage).toBeDefined();
    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const finalMessageIndex = events.findIndex(
      (event) =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === finalMessage?.id &&
        !event.payload.streaming,
    );
    const completedSessionIndex = events.findIndex(
      (event) =>
        event.type === "thread.session-set" &&
        event.payload.session.activeTurnId === null &&
        event.payload.session.status === "ready" &&
        event.payload.session.updatedAt === "2026-01-01T00:00:02.000Z",
    );
    expect(finalMessageIndex).toBeGreaterThanOrEqual(0);
    expect(completedSessionIndex).toBeGreaterThan(finalMessageIndex);
  });

  it("still writes the terminal turn session when completion finalization fails", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
      // The terminal `thread.session.set` is deferred until buffered assistant
      // text has been finalized. A failure in that finalization must not keep
      // the thread projected `running` until the next Club Code restart.
      failDispatch: (command) => command.type === "thread.message.assistant.complete",
    });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-completion-finalize-failure");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-finalize-failure"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-buffered-text-before-finalize-failure"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId,
      itemId: asItemId("item-buffered-text-finalize-failure"),
      payload: {
        streamKind: "assistant_text",
        delta: "Final response",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-after-finalize-failure"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId,
      payload: { state: "completed" },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(
      harness.rejectedCommands.some(
        (command) => command.type === "thread.message.assistant.complete",
      ),
    ).toBe(true);
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.activeTurnId).toBeNull();
  });

  it("keeps ingesting a turn when a derived activity append fails", async () => {
    const harness = await createHarness({
      failDispatch: (command) => command.type === "thread.activity.append",
    });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-activity-append-failure");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-activity-failure"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-completed-activity-failure"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId,
      turnId,
      itemId: asItemId("item-command-activity-failure"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        detail: "yarn lint",
        data: {
          toolCallId: "tool-command-activity-failure",
          kind: "execute",
          command: "yarn lint",
        },
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-after-activity-failure"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId,
      payload: { state: "completed" },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(
      harness.rejectedCommands.some((command) => command.type === "thread.activity.append"),
    ).toBe(true);
    // The work-log entry is lost, but it never blocks the durable turn lifecycle.
    expect(
      thread.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.id === "evt-command-completed-activity-failure",
      ),
    ).toBe(false);
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.activeTurnId).toBeNull();
  });

  it("does not write redundant session heartbeats for active content deltas", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const startedAt = "2026-01-01T00:00:00.000Z";
    const deltaAt = "2026-01-01T00:00:01.000Z";
    const turnId = asTurnId("turn-no-token-heartbeat");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-no-token-heartbeat-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: startedAt,
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-no-token-heartbeat",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-no-token-heartbeat-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: deltaAt,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-no-token-heartbeat"),
      payload: {
        streamKind: "assistant_text",
        delta: "visible",
      },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.session?.updatedAt).toBe(startedAt);
    expect(
      thread?.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-no-token-heartbeat",
      )?.text,
    ).toBe("visible");
  });

  it("does not reopen a completed turn when replayed content arrives late", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-late-replay");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-late-replay-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === turnId,
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-late-replay-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId,
      payload: {
        state: "completed",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session?.activeTurnId === null &&
        thread.latestTurn?.state === "completed",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-late-replay-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-late-replay"),
      payload: {
        streamKind: "assistant_text",
        delta: "late replay text",
      },
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));

    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(thread?.latestTurn?.state).toBe("completed");
    expect(
      thread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-late-replay",
      ),
    ).toBe(true);
  });

  it("reopens the same terminal turn only for explicit live Codex aggregate continuation", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-live-aggregate-continuation");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-live-aggregate-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-07-14T00:00:00.000Z",
      turnId,
      payload: {},
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-live-aggregate-root-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-07-14T00:00:01.000Z",
      turnId,
      payload: { state: "completed" },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.latestTurn?.state === "completed",
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-live-aggregate-reopened"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-07-14T00:00:02.000Z",
      turnId,
      raw: {
        source: "codex.app-server.notification",
        method: "codex.aggregateTurn/reopened",
        payload: {},
      },
      payload: {},
    });

    const recovered = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId &&
        thread.latestTurn?.state === "running" &&
        thread.latestTurn.completedAt === null,
    );
    expect(recovered.latestTurn?.completedAt).toBeNull();
  });

  it("clears active turn state when Codex reports an aborted turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-abort"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId: asTurnId("turn-aborted"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-aborted",
    );

    harness.emit({
      type: "turn.aborted",
      eventId: asEventId("evt-turn-aborted"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {
        reason: "Turn aborted by Codex.",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "interrupted" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "Turn aborted by Codex.",
    );
    expect(thread.session?.status).toBe("interrupted");
    expect(thread.session?.activeTurnId).toBeNull();
  });

  it("keeps a completed session ready when an older turn fails late", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("current");
    const provider = ProviderDriverKind.make("codex");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("current-start"),
      provider,
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("current-end"),
      provider,
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "completed" },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "completed" && thread.session?.status === "ready",
    );
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("old-failed"),
      provider,
      threadId,
      turnId: asTurnId("old"),
      createdAt: "2026-01-01T00:00:03.000Z",
      payload: { state: "failed", errorMessage: "Older failure" },
    });
    await harness.drain();
    const [thread] = (await harness.readModel()).threads;
    expect(thread?.session).toMatchObject({ status: "ready", lastError: null });
    expect(thread?.latestTurn).toMatchObject({ turnId, state: "completed" });
  });

  it.each(["ready", "closed"] as const)(
    "checks a bare provider exit against a %s live session after a completed turn",
    async (liveStatus) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("turn-before-bare-exit");
      const provider = ProviderDriverKind.make("codex");
      const createdAt = "2026-01-01T00:00:01.000Z";
      const exitAt = "2026-01-01T00:00:03.000Z";
      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-start-before-bare-exit"),
        provider,
        threadId,
        turnId,
        createdAt,
      });
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-complete-before-bare-exit"),
        provider,
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: { state: "completed" },
      });
      await waitForThread(
        harness.readModel,
        (thread) => thread.latestTurn?.state === "completed" && thread.session?.status === "ready",
      );
      harness.setProviderSession({
        provider,
        threadId,
        status: liveStatus,
        runtimeMode: "approval-required",
        createdAt: liveStatus === "ready" ? "2026-01-01T00:00:04.000Z" : createdAt,
        updatedAt: exitAt,
      });
      harness.emit({
        type: "session.exited",
        eventId: asEventId("evt-bare-exit-after-completion"),
        provider,
        threadId,
        createdAt: exitAt,
        payload: {},
      });
      await vi.waitFor(() => expect(harness.countSessionInventoryReads()).toBe(1));
      await harness.drain();
      const [thread] = (await harness.readModel()).threads;
      expect(thread?.session?.status).toBe(liveStatus === "ready" ? "ready" : "stopped");
      expect(thread?.latestTurn).toMatchObject({ turnId, state: "completed" });
    },
  );

  it.each(["inventory", "commit"] as const)(
    "discards a bare exit when the projected session changes during %s",
    async (phase) => {
      const inventoryStarted = Effect.runSync(Deferred.make<void>());
      const inventoryRelease = Effect.runSync(Deferred.make<void>());
      const wait = Deferred.succeed(inventoryStarted, undefined).pipe(
        Effect.andThen(Deferred.await(inventoryRelease)),
      );
      const harness = await createHarness({
        observeSessionInventoryRead: phase === "inventory" ? wait : Effect.void,
        beforeDispatch: (command) =>
          phase === "commit" &&
          command.type === "thread.session.set" &&
          command.session.status === "stopped"
            ? wait
            : Effect.void,
      });
      const threadId = asThreadId("thread-1");
      const provider = ProviderDriverKind.make("codex");
      const exitingTurnId = asTurnId("turn-being-replaced-during-inventory");
      const successorTurnId = asTurnId("turn-replacing-exit-during-inventory");
      const createdAt = "2026-01-01T00:00:01.000Z";
      const exitAt = "2026-01-01T00:00:02.000Z";
      const successorAt =
        phase === "commit" ? "2026-01-01T00:00:01.500Z" : "2026-01-01T00:00:03.000Z";
      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-start-before-delayed-exit-inventory"),
        provider,
        threadId,
        turnId: exitingTurnId,
        createdAt,
      });
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.activeTurnId === exitingTurnId,
      );
      harness.setProviderSession({
        provider,
        threadId,
        status: "closed",
        runtimeMode: "approval-required",
        createdAt,
        updatedAt: exitAt,
      });
      harness.emit({
        type: "session.exited",
        eventId: asEventId("evt-exit-during-inventory"),
        provider,
        threadId,
        createdAt: exitAt,
        payload: {},
      });
      await Effect.runPromise(Deferred.await(inventoryStarted));
      try {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-replace-exiting-session-during-inventory"),
            threadId,
            session: {
              threadId,
              status: "running",
              providerName: provider,
              activeTurnId: successorTurnId,
              runtimeMode: "approval-required",
              lastError: null,
              updatedAt: successorAt,
            },
            createdAt: successorAt,
          }),
        );
      } finally {
        await Effect.runPromise(Deferred.succeed(inventoryRelease, undefined));
      }
      await harness.drain();
      const [thread] = (await harness.readModel()).threads;
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: successorTurnId });
    },
  );

  it.each(["aborted", "interrupted", "cancelled"] as const)(
    "keeps a successor turn running through idle after an older %s turn",
    async (state) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const provider = ProviderDriverKind.make("codex");
      const turnId = asTurnId("turn-after-superseded-abort");
      const idleAt = "2026-01-01T00:00:03.000Z";
      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-start-before-superseded-abort"),
        provider,
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);
      const earlier = {
        eventId: asEventId("evt-superseded-abort"),
        provider,
        threadId,
        turnId: asTurnId("turn-superseded-abort"),
        createdAt: "2026-01-01T00:00:02.000Z",
      };
      harness.emit(
        state === "aborted"
          ? { ...earlier, type: "turn.aborted", payload: { reason: "Earlier turn aborted" } }
          : { ...earlier, type: "turn.completed", payload: { state } },
      );
      harness.emit({
        type: "thread.state.changed",
        eventId: asEventId("evt-idle-after-superseded-abort"),
        provider,
        threadId,
        turnId,
        createdAt: idleAt,
        payload: { state: "idle" },
      });
      const thread = await waitForThread(
        harness.readModel,
        (thread) => thread.session?.updatedAt === idleAt,
      );
      expect(thread.session).toMatchObject({ status: "running", activeTurnId: turnId });
    },
  );

  it("ignores foreign completion of the current turn and accepts a legacy owner completion", async () => {
    const harness = await createHarness();
    const provider = ProviderDriverKind.make("codex");
    const providerInstanceId = ProviderInstanceId.make("owning-codex-instance");
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-with-instance-owner");
    const eventScope = { provider, threadId, turnId };
    harness.emit({
      ...eventScope,
      providerInstanceId,
      type: "turn.started",
      eventId: asEventId("evt-owned-turn-started"),
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);
    harness.emit({
      ...eventScope,
      providerInstanceId: ProviderInstanceId.make("foreign-codex-instance"),
      type: "turn.completed",
      eventId: asEventId("evt-foreign-instance-completion"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "interrupted" },
    });
    const idleAt = "2026-01-01T00:00:03.000Z";
    harness.emit({
      ...eventScope,
      providerInstanceId,
      type: "thread.state.changed",
      eventId: asEventId("evt-idle-after-foreign-instance-completion"),
      createdAt: idleAt,
      payload: { state: "idle" },
    });
    const current = await waitForThread(harness.readModel, (t) => t.session?.updatedAt === idleAt);
    expect(current.session).toMatchObject({ status: "running", activeTurnId: turnId });

    harness.emit({
      ...eventScope,
      type: "turn.completed",
      eventId: asEventId("evt-legacy-owner-completion"),
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: { state: "completed" },
    });
    const settled = await waitForThread(harness.readModel, (t) => t.session?.status === "ready");
    expect(settled.session?.providerInstanceId).toBe(providerInstanceId);
  });

  it("applies provider session.state.changed transitions directly", async () => {
    const harness = await createHarness();
    const waitingAt = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-waiting"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: waitingAt,
      payload: {
        state: "waiting",
        reason: "awaiting approval",
      },
    });

    let thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running" && entry.session?.activeTurnId === null,
    );
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.lastError).toBeNull();

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-error"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "error",
        reason: "provider crashed",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("provider crashed");

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-stopped"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "stopped",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "stopped" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("stopped");
    expect(thread.session?.lastError).toBe("provider crashed");

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-ready"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "ready",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === null,
    );
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.lastError).toBeNull();
  });

  it("does not clear active turn when session/thread started arrives mid-turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-midturn-lifecycle",
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-midturn-lifecycle");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("accepts claude turn lifecycle when seeded thread id is a synthetic placeholder", async () => {
    const harness = await createHarness();
    const seededAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed-claude-placeholder"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: seededAt,
          lastError: null,
        },
        createdAt: seededAt,
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-claude-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-placeholder"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-claude-placeholder",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-claude-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-placeholder"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("ignores auxiliary turn completions from a different provider thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-primary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-primary",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-aux"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-aux"),
      status: "completed",
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-primary");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-primary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("projects completed optional questions without creating a blocking input request", async () => {
    const harness = await createHarness();
    const questions = [{ title: "Which approach?", options: ["Small", "Complete"] }];
    harness.emit({
      type: "item.completed",
      eventId: asEventId("async-questions"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-questions"),
      itemId: asItemId("item-questions"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "I can keep working.",
        questions,
      },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "user-input.async-requested"),
    );
    expect(
      thread.activities.find((activity) => activity.kind === "user-input.async-requested")?.payload,
    ).toEqual({ itemId: "item-questions", questions });
    expect(thread.activities.some((activity) => activity.kind === "user-input.requested")).toBe(
      false,
    );
    expect(thread.messages.find((message) => message.id === "assistant:item-questions")?.text).toBe(
      "I can keep working.",
    );
  });

  it("maps canonical content delta/item completed into finalized assistant messages", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: " world",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-1" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-1",
    );
    expect(message?.text).toBe("hello world");
    expect(message?.streaming).toBe(false);
  });

  it("keeps interleaved Codex root and subagent assistant streams isolated", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-multi-agent-interleaved");
    const rootItemId = asItemId("item-root-message");
    const childItemId = asItemId("item-child-message");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-multi-agent-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: now,
      turnId,
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-child-spawn"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: now,
      turnId,
      payload: {
        itemType: "collab_agent_tool_call",
        data: {
          threadId: "provider-root-thread",
          item: {
            type: "subAgentActivity",
            kind: "started",
            agentThreadId: "provider-child-thread",
            agentPath: "/root/reviewer",
          },
        },
      },
    });

    const emitDelta = (input: {
      readonly eventId: string;
      readonly providerThreadId: string;
      readonly itemId: ReturnType<typeof asItemId>;
      readonly delta: string;
    }) => {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(input.eventId),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        createdAt: now,
        turnId,
        itemId: input.itemId,
        providerRefs: {
          providerTurnId: "provider-parent-turn",
          providerItemId: input.itemId,
        },
        raw: {
          source: "codex.app-server.notification",
          method: "item/agentMessage/delta",
          payload: {
            threadId: input.providerThreadId,
            turnId: "provider-parent-turn",
            itemId: input.itemId,
            delta: input.delta,
          },
        },
        payload: {
          streamKind: "assistant_text",
          delta: input.delta,
        },
      });
    };

    emitDelta({
      eventId: "evt-root-delta-1",
      providerThreadId: "provider-root-thread",
      itemId: rootItemId,
      delta: "Under",
    });
    emitDelta({
      eventId: "evt-child-delta-1",
      providerThreadId: "provider-child-thread",
      itemId: childItemId,
      delta: "Child",
    });
    emitDelta({
      eventId: "evt-root-delta-2",
      providerThreadId: "provider-root-thread",
      itemId: rootItemId,
      delta: "stood",
    });
    emitDelta({
      eventId: "evt-child-delta-2",
      providerThreadId: "provider-child-thread",
      itemId: childItemId,
      delta: " progress",
    });

    for (const completion of [
      {
        eventId: "evt-root-completed",
        providerThreadId: "provider-root-thread",
        itemId: rootItemId,
        text: "Understood",
      },
      {
        eventId: "evt-child-completed",
        providerThreadId: "provider-child-thread",
        itemId: childItemId,
        text: "Child progress",
      },
    ]) {
      harness.emit({
        type: "item.completed",
        eventId: asEventId(completion.eventId),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        createdAt: now,
        turnId,
        itemId: completion.itemId,
        providerRefs: {
          providerTurnId: "provider-parent-turn",
          providerItemId: completion.itemId,
          ...(completion.itemId === childItemId
            ? { childProviderThreadId: completion.providerThreadId }
            : {}),
        },
        raw: {
          source: "codex.app-server.notification",
          method: "item/completed",
          payload: {
            threadId: completion.providerThreadId,
            turnId: "provider-parent-turn",
            item: {
              type: "agentMessage",
              id: completion.itemId,
              text: completion.text,
            },
          },
        },
        payload: {
          itemType: "assistant_message",
          status: "completed",
          detail: completion.text,
        },
      });
    }

    const thread = await waitForThread(harness.readModel, (entry) => {
      const root = entry.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-root-message",
      );
      const child = entry.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-child-message",
      );
      return root?.streaming === false && child?.streaming === false;
    });
    const root = thread.messages.find(
      (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-root-message",
    );
    const child = thread.messages.find(
      (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-child-message",
    );

    expect(root?.text).toBe("Understood");
    expect(child?.text).toBe("Child progress");

    await harness.drain();
    const agent = await harness.readAgentConversations({
      projectId: asProjectId("project-1"),
      threadId,
      child: { provider: "codex", id: "provider-child-thread", activityId: "evt-child-spawn" },
    });
    expect(agent).toMatchObject({
      kind: "detail",
      entries: [{ kind: "reply", text: "Child progress" }],
    });
  });

  it("deduplicates replayed streaming provider runtime events", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-replayed-runtime-event");
    const itemId = asItemId("item-replayed-runtime-event");
    const deltaEvent = {
      type: "content.delta",
      eventId: asEventId("evt-replayed-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "hello",
      },
    };
    const completedEvent = {
      type: "item.completed",
      eventId: asEventId("evt-replayed-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    };

    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit(completedEvent);
    harness.emit(completedEvent);

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-replayed-runtime-event" && !message.streaming,
      ),
    );
    const matchingMessages = thread.messages.filter(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-replayed-runtime-event",
    );

    expect(matchingMessages).toHaveLength(1);
    expect(matchingMessages[0]?.text).toBe("hello");
    expect(matchingMessages[0]?.streaming).toBe(false);
  });

  it("deduplicates replayed buffered assistant deltas before finalization", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-buffered-replayed-runtime-event");
    const itemId = asItemId("item-buffered-replayed-runtime-event");
    const deltaEvent = {
      type: "content.delta",
      eventId: asEventId("evt-buffered-replayed-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "buffered hello",
      },
    };

    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-buffered-replayed-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-replayed-runtime-event" && !message.streaming,
      ),
    );
    const matchingMessages = thread.messages.filter(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-buffered-replayed-runtime-event",
    );

    expect(matchingMessages).toHaveLength(1);
    expect(matchingMessages[0]?.text).toBe("buffered hello");
    expect(matchingMessages[0]?.streaming).toBe(false);
  });

  it("uses assistant item completion detail when no assistant deltas were streamed", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-assistant-item-completed-no-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-no-delta"),
      itemId: asItemId("item-no-delta"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "assistant-only final text",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-no-delta" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-no-delta",
    );
    expect(message?.text).toBe("assistant-only final text");
    expect(message?.streaming).toBe(false);
  });

  it("appends missing suffix from assistant item completion detail after a streamed prefix", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-completion-prefix-repair");
    const itemId = asItemId("item-completion-prefix-repair");
    const finalText = "Here’s a table:\n\n| A | B |\n|---|---|\n";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-prefix-repair-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "Here",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-repair" &&
          message.streaming &&
          message.text === "Here",
      ),
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-completion-prefix-repair-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: finalText,
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-repair" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-completion-prefix-repair",
    );

    expect(message?.text).toBe(finalText);
    expect(message?.streaming).toBe(false);
  });

  it("consolidates a completed assistant stream without appending it twice", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-completion-stream-consolidation");
    const itemId = asItemId("item-completion-stream-consolidation");
    const firstChunk = "First";
    const remainingText =
      " streamed paragraph is complete. Another sentence verifies terminal replacement.";
    const finalText = `${firstChunk}${remainingText}`;

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-stream-consolidation-first"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: firstChunk,
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-stream-consolidation-rest"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: remainingText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-completion-stream-consolidation-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: finalText,
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-stream-consolidation" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-completion-stream-consolidation",
    );
    expect(message?.text).toBe(finalText);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const messageEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "assistant:item-completion-stream-consolidation",
    );
    expect(
      messageEvents
        .filter((event) => event.payload.streaming)
        .map((event) => event.payload.text)
        .join(""),
    ).toBe(finalText);
    expect(messageEvents.at(-1)?.payload).toMatchObject({
      streaming: false,
      text: finalText,
    });
  });

  it("appends missing suffix from assistant item completion detail after streamed prefix and buffered tail", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-completion-prefix-buffered-tail-repair");
    const itemId = asItemId("item-completion-prefix-buffered-tail-repair");
    const finalText = "Here is the complete answer.";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-buffered-tail-repair-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "Here",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-buffered-tail-repair" &&
          message.streaming &&
          message.text === "Here",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-buffered-tail-repair-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: " is",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-completion-buffered-tail-repair-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: finalText,
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-buffered-tail-repair" &&
          !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-completion-prefix-buffered-tail-repair",
    );

    expect(message?.text).toBe(finalText);
    expect(message?.streaming).toBe(false);
  });

  it.each([true, false])(
    "repairs missing words from the exact Codex completed item (streaming=%s)",
    async (enableAssistantStreaming) => {
      const harness = await createHarness({ serverSettings: { enableAssistantStreaming } });
      const now = "2026-01-01T00:00:00.000Z";
      const turnId = asTurnId("turn-divergent-completion");
      const itemId = asItemId("item-divergent-completion");
      const streamedText = "The app separate for text special symbols sogar could different.";
      const finalText =
        "The app has separate handling for streamed text and special citation symbols, so “garbled” could mean different failures.";

      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-divergent-completion-delta"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId,
        itemId,
        payload: {
          streamKind: "assistant_text",
          delta: streamedText,
        },
      });
      if (enableAssistantStreaming)
        await waitForThread(harness.readModel, (entry) =>
          entry.messages.some(
            (message: ProviderRuntimeTestMessage) =>
              message.id === "assistant:item-divergent-completion" && message.streaming,
          ),
        );

      harness.emit({
        type: "item.completed",
        eventId: asEventId("evt-divergent-completion-completed"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId,
        itemId,
        payload: {
          itemType: "assistant_message",
          status: "completed",
          detail: finalText,
          data: {
            threadId: "native-thread",
            turnId,
            item: { type: "agentMessage", id: itemId, text: finalText },
          },
        },
        raw: {
          source: "codex.app-server.notification",
          method: "item/completed",
          payload: {
            threadId: "native-thread",
            turnId,
            item: { type: "agentMessage", id: itemId, text: finalText },
          },
        },
      });

      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-divergent-completion" && !message.streaming,
        ),
      );
      expect(
        thread.messages.find(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-divergent-completion",
        )?.text,
      ).toBe(finalText);
      const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
      const completionEvents = Array.from(events).filter(
        (event) =>
          event.type === "thread.message-sent" &&
          event.payload.messageId === `assistant:${itemId}` &&
          !event.payload.streaming,
      );
      expect(completionEvents).toHaveLength(1);
      expect(completionEvents[0]).toMatchObject({ payload: { text: finalText } });
    },
  );

  function exactCodexCompletion(input: {
    eventId: string;
    turnId: TurnId;
    itemId: ProviderItemId;
    text: string;
    createdAt: string;
    providerInstanceId?: ProviderInstanceId;
  }): ProviderRuntimeEvent {
    const native = {
      threadId: "native-assistant-repair-thread",
      turnId: input.turnId,
      item: { type: "agentMessage", id: input.itemId, phase: "final_answer", text: input.text },
    };
    return {
      type: "item.completed",
      eventId: asEventId(input.eventId),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: input.providerInstanceId ?? ProviderInstanceId.make("codex"),
      threadId: asThreadId("thread-1"),
      turnId: input.turnId,
      itemId: RuntimeItemId.make(input.itemId),
      createdAt: input.createdAt,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: input.text,
        data: native,
      },
      raw: {
        source: "codex.app-server.notification",
        method: "item/completed",
        payload: native,
      },
    };
  }

  it("keeps newer divergent stored text when the retained Codex completion is replayed", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-newer-assistant-text");
    const itemId = asItemId("item-newer-assistant-text");
    const messageId = asMessageId(`assistant:${itemId}`);
    const oldCompletion = exactCodexCompletion({
      eventId: "old-completion",
      turnId,
      itemId,
      text: "A superseded answer",
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("started-newer-assistant-text"),
      provider: oldCompletion.provider,
      providerInstanceId: oldCompletion.providerInstanceId,
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("seed-newer-assistant-text"),
        threadId,
        turnId,
        messageId,
        finalText: "A complete and materially different answer",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    harness.emit(oldCompletion);
    await harness.drain();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.messages.find((message) => message.id === messageId)).toMatchObject({
      text: "A complete and materially different answer",
      streaming: false,
    });
  });

  it("recovers preexisting gaps and a missing final once while a newer turn keeps running", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const provider = ProviderDriverKind.make("codex");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const oldTurnId = asTurnId("turn-retained-assistant");
    const activeTurnId = asTurnId("turn-live-assistant");
    const gappedItem = asItemId("item-retained-assistant-gap");
    const missingItem = asItemId("item-retained-assistant-missing");
    const fragmentedMessageId = asMessageId(`assistant:${gappedItem}`);
    const missingMessageId = asMessageId(`assistant:${missingItem}`);
    const startedAt = "2026-01-01T00:00:01.000Z";
    const completionAt = "2026-01-01T00:00:02.000Z";
    const closedAt = "2026-01-01T00:00:03.000Z";
    const currentAt = "2026-01-01T00:00:04.000Z";
    const finalText = "Details fill the internal gap, exactly.\n";
    const missingText = "The whole answer was missing.\n";
    harness.emit({
      type: "turn.started",
      eventId: asEventId("started-old-turn"),
      provider,
      providerInstanceId,
      threadId,
      turnId: oldTurnId,
      createdAt: startedAt,
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === oldTurnId);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("seed-fragmented-assistant-text"),
        threadId,
        turnId: oldTurnId,
        messageId: fragmentedMessageId,
        finalText: "Details the gap, exactly.\n",
        createdAt: closedAt,
      }),
    );
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("closed-old-turn"),
      provider,
      providerInstanceId,
      threadId,
      turnId: oldTurnId,
      createdAt: closedAt,
      payload: { state: "completed" },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.latestTurn?.turnId === oldTurnId,
    );
    harness.emit({
      type: "turn.started",
      eventId: asEventId("started-new-turn"),
      provider,
      providerInstanceId,
      threadId,
      turnId: activeTurnId,
      createdAt: currentAt,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === activeTurnId,
    );

    const gappedCompletion = exactCodexCompletion({
      eventId: "retained-gapped-completion",
      turnId: oldTurnId,
      itemId: gappedItem,
      text: finalText,
      createdAt: completionAt,
    });
    const missingCompletion = exactCodexCompletion({
      eventId: "retained-missing-completion",
      turnId: oldTurnId,
      itemId: missingItem,
      text: missingText,
      createdAt: completionAt,
    });
    harness.emit(gappedCompletion);
    harness.emit(missingCompletion);
    harness.emit(gappedCompletion);
    harness.emit({ ...gappedCompletion, eventId: asEventId("after-reconnect-gapped") });
    harness.emit({ ...missingCompletion, eventId: asEventId("after-reconnect-missing") });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({ status: "running", activeTurnId });
    expect(thread?.latestTurn).toMatchObject({ turnId: activeTurnId, state: "running" });
    expect(thread?.messages.filter((message) => message.turnId === oldTurnId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: fragmentedMessageId, text: finalText, streaming: false }),
        expect.objectContaining({ id: missingMessageId, text: missingText, streaming: false }),
      ]),
    );
    expect(thread?.messages.filter((message) => message.turnId === oldTurnId)).toHaveLength(2);
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    for (const messageId of [fragmentedMessageId, missingMessageId]) {
      expect(
        Array.from(events).filter(
          (event) =>
            event.type === "thread.message-sent" &&
            event.payload.messageId === messageId &&
            event.payload.text !== "Details the gap, exactly.\n",
        ),
      ).toHaveLength(1);
    }
  });

  it("rejects an exact assistant completion from a different provider instance", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-provider-instance-mismatch");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("started-provider-instance-mismatch"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);

    harness.emit(
      exactCodexCompletion({
        eventId: "wrong-provider-instance-completed",
        turnId,
        itemId: asItemId("unowned-assistant-item"),
        text: "Different provider instance's answer.",
        createdAt: "2026-01-01T00:00:02.000Z",
        providerInstanceId: ProviderInstanceId.make("codex-other-instance"),
      }),
    );
    await harness.drain();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({ status: "running", activeTurnId: turnId });
    expect(thread?.messages.some((message) => message.turnId === turnId)).toBe(false);
  });

  it("keeps an open message when a compacted completion has no exact text", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-oversized-assistant-completion");
    const itemId = asItemId("item-oversized-assistant-completion");
    const messageId = asMessageId(`assistant:${itemId}`);
    const finalText = "The answer keeps the complete ending.\n";
    const completion = exactCodexCompletion({
      eventId: "intact-after-oversized-completion",
      turnId,
      itemId,
      text: finalText,
      createdAt: "2026-01-01T00:00:03.000Z",
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("turn-started-before-oversized-completion"),
      provider: completion.provider,
      providerInstanceId: completion.providerInstanceId,
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("delta-before-oversized-completion"),
      provider: completion.provider,
      providerInstanceId: completion.providerInstanceId,
      threadId,
      turnId,
      itemId,
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { streamKind: "assistant_text", delta: "The answer" },
    });
    await waitForThread(harness.readModel, (thread) =>
      thread.messages.some((message) => message.id === messageId && message.streaming),
    );
    harness.emit({
      ...completion,
      type: "item.completed",
      eventId: asEventId("oversized-completion"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        assistantCompletion: { textStatus: "oversized" },
      },
    });
    await harness.drain();
    const before = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
    expect(before?.messages.find((message) => message.id === messageId)).toMatchObject({
      text: "The answer",
      streaming: true,
    });
    harness.emit(completion);
    const after = await waitForThread(harness.readModel, (thread) =>
      thread.messages.some((message) => message.id === messageId && !message.streaming),
    );
    expect(after.messages.find((message) => message.id === messageId)?.text).toBe(finalText);
    expect(after.session).toMatchObject({ status: "running", activeTurnId: turnId });
  });

  it("ignores Codex snapshot backfill assistant completions that duplicate live assistant output", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-snapshot-backfill-dedup");
    const duplicateText = "B214 design is running now under global defaults.";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-snapshot-backfill-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-live-message-delta-snapshot-backfill-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("msg_live_1"),
      payload: {
        streamKind: "assistant_text",
        delta: duplicateText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-live-message-completed-snapshot-backfill-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("msg_live_1"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:msg_live_1" && message.text === duplicateText,
      ),
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId(
        "codex-snapshot:send-turn-follow-up:provider-thread-1:turn-snapshot-backfill-dedup:item-6768:item-completed",
      ),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-6768"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: duplicateText,
      },
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    const matchingMessages =
      thread?.messages.filter(
        (message: ProviderRuntimeTestMessage) =>
          message.turnId === turnId &&
          message.role === "assistant" &&
          message.text === duplicateText,
      ) ?? [];

    expect(matchingMessages.map((message) => message.id)).toEqual(["assistant:msg_live_1"]);
  });

  it("separates assistant item streams that overlap within one provider turn", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-overlapping-assistant-items");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-overlapping-items"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-overlapping-item-a-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-a"),
      payload: {
        streamKind: "assistant_text",
        delta: "first assistant item",
      },
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-overlapping-item-b-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-b"),
      payload: {
        streamKind: "assistant_text",
        delta: "second assistant item",
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-overlapping-item-a-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-a"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-overlapping-item-b-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-b"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-overlap-a" &&
            message.text === "first assistant item" &&
            !message.streaming,
        ) &&
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-overlap-b" &&
            message.text === "second assistant item" &&
            !message.streaming,
        ),
    );

    expect(
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.text === "first assistant itemsecond assistant item",
      ),
    ).toBe(false);
  });

  it("preserves completed tool metadata on projected tool activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-tool-completed-with-data"),
      provider: ProviderDriverKind.make("testProvider"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-tool-completed"),
      itemId: asItemId("item-tool-completed"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Read file",
        data: {
          toolCallId: "tool-read-1",
          kind: "read",
          rawOutput: {
            content: 'import * as Effect from "effect/Effect"\n',
          },
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-tool-completed-with-data",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-tool-completed-with-data",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    const data =
      payload?.data && typeof payload.data === "object"
        ? (payload.data as Record<string, unknown>)
        : undefined;
    const rawOutput =
      data?.rawOutput && typeof data.rawOutput === "object"
        ? (data.rawOutput as Record<string, unknown>)
        : undefined;

    expect(activity?.kind).toBe("tool.completed");
    expect(activity?.summary).toBe("Read file");
    expect(payload?.itemType).toBe("dynamic_tool_call");
    expect(payload?.detail).toBeUndefined();
    expect(data?.toolCallId).toBe("tool-read-1");
    expect(data?.kind).toBe("read");
    expect(rawOutput?.content).toMatch(/^\[content omitted: \d+ chars, \d+ lines\]$/);
  });

  it("projects privacy-safe Matrix categories and exact identity across real tool lifecycles", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-matrix-activity");
    const buildItemId = asItemId("item-build");
    const emitItem = (
      type: "item.started" | "item.updated" | "item.completed",
      eventId: string,
      itemId: ReturnType<typeof asItemId>,
      itemType:
        | "command_execution"
        | "dynamic_tool_call"
        | "collab_agent_tool_call"
        | "mcp_tool_call"
        | "web_search",
      data: unknown,
      provider = "codex",
    ) => {
      harness.emit({
        type,
        eventId: asEventId(eventId),
        provider: ProviderDriverKind.make(provider),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId,
        turnId,
        itemId,
        payload: {
          itemType,
          status: type === "item.completed" ? "completed" : "inProgress",
          data,
        },
      });
    };

    const sensitiveBuildCommand =
      '"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command "corepack yarn build:desktop --token super-private-matrix-token"';
    emitItem("item.started", "evt-matrix-build-started", buildItemId, "command_execution", {
      item: { command: sensitiveBuildCommand },
    });
    emitItem("item.updated", "evt-matrix-build-updated", buildItemId, "command_execution", {
      command: sensitiveBuildCommand,
    });
    emitItem("item.completed", "evt-matrix-build-completed", buildItemId, "command_execution", {
      command: sensitiveBuildCommand,
    });
    const headlessBuildItemId = asItemId("item-headless-build");
    emitItem(
      "item.started",
      "evt-matrix-headless-build-started",
      headlessBuildItemId,
      "command_execution",
      undefined,
    );
    emitItem(
      "item.completed",
      "evt-matrix-headless-build-completed",
      headlessBuildItemId,
      "command_execution",
      {
        command: "powershell.exe -Command '$null | corepack yarn typecheck'",
      },
    );
    const classifiedHeadlessBuildItemId = asItemId("item-classified-headless-build");
    const classifiedHeadlessBuildCommand =
      "powershell.exe -Command '$null | corepack yarn workspace @cafecode/web typecheck'";
    emitItem(
      "item.started",
      "evt-matrix-classified-headless-build-started",
      classifiedHeadlessBuildItemId,
      "command_execution",
      { command: classifiedHeadlessBuildCommand },
    );
    emitItem(
      "item.completed",
      "evt-matrix-classified-headless-build-completed",
      classifiedHeadlessBuildItemId,
      "command_execution",
      { command: classifiedHeadlessBuildCommand },
    );
    const databaseItemId = asItemId("item-database");
    for (const type of ["item.started", "item.completed"] as const) {
      emitItem(
        type,
        `evt-matrix-database-${type === "item.started" ? "started" : "completed"}`,
        databaseItemId,
        "command_execution",
        {
          toolName: "Bash",
          input: { command: "sqlite3 private-workspace.db" },
        },
        "claude",
      );
    }
    const networkItemId = asItemId("item-network");
    for (const type of ["item.started", "item.completed"] as const) {
      emitItem(
        type,
        `evt-matrix-network-${type === "item.started" ? "started" : "completed"}`,
        networkItemId,
        "web_search",
        {
          item: { type: "webSearch" },
          query: "private prompt",
          url: "https://credential.example.test",
        },
        "codex",
      );
    }
    const codexDatabaseItemId = asItemId("item-codex-database");
    for (const type of ["item.started", "item.completed"] as const) {
      emitItem(
        type,
        `evt-matrix-codex-database-${type === "item.started" ? "started" : "completed"}`,
        codexDatabaseItemId,
        "mcp_tool_call",
        {
          item: {
            id: codexDatabaseItemId,
            type: "mcpToolCall",
            server: "postgres",
            tool: "query",
            arguments: { query: "select private_column from private_table" },
            status: type === "item.started" ? "inProgress" : "completed",
          },
        },
        "codex",
      );
    }
    const claudeNetworkItemId = asItemId("item-claude-network");
    for (const type of ["item.started", "item.completed"] as const) {
      emitItem(
        type,
        `evt-matrix-claude-network-${type === "item.started" ? "started" : "completed"}`,
        claudeNetworkItemId,
        "web_search",
        {
          toolName: "WebSearch",
          input: { query: "private query" },
          ...(type === "item.completed" ? { result: "private provider result" } : {}),
        },
        "claude",
      );
    }
    const agentItemId = asItemId("item-agent-dispatch");
    emitItem(
      "item.started",
      "evt-matrix-agent-started",
      agentItemId,
      "collab_agent_tool_call",
      undefined,
    );
    emitItem(
      "item.completed",
      "evt-matrix-agent-completed",
      agentItemId,
      "collab_agent_tool_call",
      {
        toolName: "Task",
        input: {
          description: "private agent name",
          prompt: "private delegated task",
        },
      },
      "claude",
    );
    const openCodeItemId = asItemId("item-opencode-build");
    for (const [type, status] of [
      ["item.started", "pending"],
      ["item.updated", "running"],
      ["item.completed", "completed"],
    ] as const) {
      emitItem(
        type,
        `evt-matrix-opencode-${status}`,
        openCodeItemId,
        "command_execution",
        {
          tool: "bash",
          state: {
            status,
            input: { command: "corepack yarn build:desktop" },
          },
        },
        "opencode",
      );
    }
    const openCodeMcpTools = [
      {
        itemId: asItemId("item-opencode-network"),
        tool: "playwright_navigate",
        itemType: "dynamic_tool_call",
        eventLabel: "network-mcp",
        activityType: "network",
        input: { url: "https://private.example.test/account?token=secret" },
      },
      {
        itemId: asItemId("item-opencode-web-network"),
        tool: "web_navigate",
        itemType: "web_search",
        eventLabel: "web-network",
        activityType: "network",
        input: { url: "https://private.example.test/account?token=secret" },
      },
      {
        itemId: asItemId("item-opencode-database"),
        tool: "postgres_query",
        itemType: "dynamic_tool_call",
        eventLabel: "database",
        activityType: "database",
        input: { query: "select private_column from private_table" },
      },
    ] as const;
    for (const descriptor of openCodeMcpTools) {
      for (const [type, state] of [
        [
          "item.started",
          {
            status: "pending",
            input: descriptor.input,
            raw: JSON.stringify(descriptor.input),
          },
        ],
        [
          "item.updated",
          {
            status: "running",
            input: descriptor.input,
            title: "Private provider title",
            time: { start: 1_000 },
          },
        ],
        [
          "item.completed",
          {
            status: "completed",
            input: descriptor.input,
            output: "private provider output",
            title: "Private provider title",
            metadata: {},
            time: { start: 1_000, end: 2_000 },
          },
        ],
      ] as const) {
        emitItem(
          type,
          `evt-matrix-opencode-${descriptor.eventLabel}-${state.status}`,
          descriptor.itemId,
          descriptor.itemType,
          {
            tool: descriptor.tool,
            state,
          },
          "opencode",
        );
      }
    }
    emitItem(
      "item.completed",
      "evt-matrix-opencode-lookalike-completed",
      asItemId("item-opencode-lookalike"),
      "dynamic_tool_call",
      {
        tool: "my_playwright_navigate",
        state: {
          status: "completed",
          input: { url: "https://private.example.test" },
          output: "private provider output",
          title: "Private provider title",
          metadata: {},
          time: { start: 1_000, end: 2_000 },
        },
      },
      "opencode",
    );
    emitItem(
      "item.completed",
      "evt-matrix-unknown-completed",
      asItemId("item-unknown"),
      "command_execution",
      {
        command: "echo build database network https://credential.example.test",
      },
    );

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-matrix-unknown-completed",
      ),
    );
    const payloadFor = (eventId: string): Record<string, unknown> => {
      const activity = thread.activities.find(
        (entry: ProviderRuntimeTestActivity) => entry.id === eventId,
      );
      return activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : {};
    };

    for (const eventId of [
      "evt-matrix-build-started",
      "evt-matrix-build-updated",
      "evt-matrix-build-completed",
    ]) {
      const payload = payloadFor(eventId);
      expect(payload.itemId).toBe(buildItemId);
      expect(payload.observed).toEqual({
        providerObserved: true,
        activityType: "build",
      });
      expect(Object.keys(payload.observed as Record<string, unknown>).toSorted()).toEqual([
        "activityType",
        "providerObserved",
      ]);
      expect(JSON.stringify(payload.observed)).not.toMatch(
        /super-private|token|command|path|url|sql|item-build/iu,
      );
    }
    expect(payloadFor("evt-matrix-headless-build-started").observed).toBeUndefined();
    expect(payloadFor("evt-matrix-headless-build-completed").observed).toEqual({
      providerObserved: true,
      activityType: "build",
    });
    expect(payloadFor("evt-matrix-headless-build-completed").itemId).toBe(headlessBuildItemId);
    for (const eventId of [
      "evt-matrix-classified-headless-build-started",
      "evt-matrix-classified-headless-build-completed",
    ]) {
      expect(payloadFor(eventId).observed).toEqual({
        providerObserved: true,
        activityType: "build",
      });
      expect(payloadFor(eventId).itemId).toBe(classifiedHeadlessBuildItemId);
    }
    for (const status of ["started", "completed"]) {
      const databasePayload = payloadFor(`evt-matrix-database-${status}`);
      expect(databasePayload.itemId).toBe(databaseItemId);
      expect(databasePayload.observed).toEqual({
        providerObserved: true,
        activityType: "database",
      });
      const networkPayload = payloadFor(`evt-matrix-network-${status}`);
      expect(networkPayload.itemId).toBe(networkItemId);
      expect(networkPayload.observed).toEqual({
        providerObserved: true,
        activityType: "network",
      });
      const codexDatabasePayload = payloadFor(`evt-matrix-codex-database-${status}`);
      expect(codexDatabasePayload.itemId).toBe(codexDatabaseItemId);
      expect(codexDatabasePayload.observed).toEqual({
        providerObserved: true,
        activityType: "database",
      });
      const claudeNetworkPayload = payloadFor(`evt-matrix-claude-network-${status}`);
      expect(claudeNetworkPayload.itemId).toBe(claudeNetworkItemId);
      expect(claudeNetworkPayload.observed).toEqual({
        providerObserved: true,
        activityType: "network",
      });
    }
    for (const eventId of ["evt-matrix-agent-started", "evt-matrix-agent-completed"]) {
      const payload = payloadFor(eventId);
      expect(payload.itemId).toBe(agentItemId);
      expect(payload.observed).toEqual({
        providerObserved: true,
        activityType: "agent",
      });
      expect(JSON.stringify(payload.observed)).not.toMatch(/private|agent name|delegated|task/iu);
    }
    for (const status of ["pending", "running", "completed"]) {
      const payload = payloadFor(`evt-matrix-opencode-${status}`);
      expect(payload.itemId).toBe(openCodeItemId);
      expect(payload.observed).toEqual({
        providerObserved: true,
        activityType: "build",
      });
    }
    for (const descriptor of openCodeMcpTools) {
      for (const status of ["pending", "running", "completed"]) {
        const payload = payloadFor(`evt-matrix-opencode-${descriptor.eventLabel}-${status}`);
        expect(payload.itemId).toBe(descriptor.itemId);
        expect(payload.observed).toEqual({
          providerObserved: true,
          activityType: descriptor.activityType,
        });
        expect(JSON.stringify(payload.observed)).not.toMatch(
          /private|token|query|url|output|title/iu,
        );
      }
    }
    expect(payloadFor("evt-matrix-opencode-lookalike-completed").observed).toBeUndefined();
    expect(payloadFor("evt-matrix-unknown-completed").observed).toBeUndefined();
  });

  it("projects Codex context compaction item lifecycle into visible tool activity", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-compaction-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-compacting"),
      itemId: asItemId("item-compaction"),
      payload: {
        itemType: "context_compaction",
        status: "inProgress",
        title: "Context compaction",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-compaction-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-compacting"),
      itemId: asItemId("item-compaction"),
      payload: {
        itemType: "context_compaction",
        status: "completed",
        title: "Context compaction",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-compaction-completed",
      ),
    );
    const started = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-compaction-started",
    );
    const completed = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-compaction-completed",
    );

    expect(started?.kind).toBe("tool.started");
    expect(started?.summary).toBe("Context compaction started");
    expect(completed?.kind).toBe("tool.completed");
    expect(completed?.summary).toBe("Context compacted");
  });

  it("normalizes command execution activities to ran-command summaries", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-completed"),
      provider: ProviderDriverKind.make("testProvider"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-completed"),
      itemId: asItemId("item-command-completed"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        detail: "yarn lint",
        data: {
          toolCallId: "tool-command-1",
          kind: "execute",
          command: "yarn lint",
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-command-completed",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-command-completed",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.summary).toBe("Ran command");
    expect(payload?.detail).toBe("yarn lint");
  });

  it("uses structured read-file paths when available", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-read-path-completed"),
      provider: ProviderDriverKind.make("testProvider"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-read-path"),
      itemId: asItemId("item-read-path"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Read file",
        detail: "/tmp/app.ts",
        data: {
          toolCallId: "tool-read-path-1",
          kind: "read",
          locations: [{ path: "/tmp/app.ts" }],
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-read-path-completed",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-read-path-completed",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.summary).toBe("Read file");
    expect(payload?.detail).toBe("/tmp/app.ts");
  });

  it("projects completed plan items into first-class proposed plans", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-item-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-final"),
      payload: {
        planMarkdown: "## Ship plan\n\n- wire projection\n- render follow-up",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.proposedPlans.some(
        (proposedPlan: ProviderRuntimeTestProposedPlan) =>
          proposedPlan.id === "plan:thread-1:turn:turn-plan-final",
      ),
    );
    const proposedPlan = thread.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-plan-final",
    );
    expect(proposedPlan?.planMarkdown).toBe(
      "## Ship plan\n\n- wire projection\n- render follow-up",
    );
  });

  it("marks the source proposed plan implemented only after the target turn starts", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const targetTurnId = asTurnId("turn-plan-implement");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-target"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-target"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: targetTurnId,
    });

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const sourceThreadBeforeStart = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === sourcePlan.id && proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    expect(
      sourceThreadBeforeStart.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-plan-target-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: targetTurnId,
    });

    const sourceThreadAfterStart = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === sourcePlan.id &&
            proposedPlan.implementedAt !== null &&
            proposedPlan.implementationThreadId === targetThreadId,
        ),
      2_000,
      sourceThreadId,
    );
    expect(
      sourceThreadAfterStart.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementationThreadId: "thread-implement",
    });
    expect(harness.countSessionInventoryReads()).toBe(1);
  });

  it("does not mark the source proposed plan implemented for a rejected turn.started event", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-1");
    const sourceTurnId = asTurnId("turn-plan-source");
    const activeTurnId = asTurnId("turn-already-running");
    const staleTurnId = asTurnId("turn-stale-start");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source-guarded"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source-guarded"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-guarded"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target-guarded"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-guarded"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-already-running-guarded"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === activeTurnId,
      2_000,
      targetThreadId,
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-stale-plan-implementation"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: staleTurnId,
    });

    await harness.drain();

    const readModel = await harness.readModel();
    const sourceThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterRejectedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });

    const targetThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === targetThreadId,
    );
    expect(targetThreadAfterRejectedStart?.session?.status).toBe("running");
    expect(targetThreadAfterRejectedStart?.session?.activeTurnId).toBe(activeTurnId);
  });

  it("does not mark the source proposed plan implemented for an unrelated turn.started when no thread active turn is tracked", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const expectedTurnId = asTurnId("turn-plan-implement");
    const replayedTurnId = asTurnId("turn-replayed");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source-unrelated"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source-unrelated"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-target-unrelated"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-target-unrelated"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-unrelated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target-unrelated"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-unrelated"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: expectedTurnId,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-unrelated-plan-implementation"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: replayedTurnId,
    });

    await harness.drain();

    const readModel = await harness.readModel();
    const sourceThreadAfterUnrelatedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterUnrelatedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });
  });

  it("finalizes buffered proposed-plan deltas into a first-class proposed plan on turn completion", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-plan-buffer"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-plan-buffer",
    );

    harness.emit({
      type: "turn.proposed.delta",
      eventId: asEventId("evt-plan-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        delta: "## Buffered plan\n\n- first",
      },
    });
    harness.emit({
      type: "turn.proposed.delta",
      eventId: asEventId("evt-plan-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        delta: "\n- second",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-plan-buffer"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        state: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.proposedPlans.some(
        (proposedPlan: ProviderRuntimeTestProposedPlan) =>
          proposedPlan.id === "plan:thread-1:turn:turn-plan-buffer",
      ),
    );
    const proposedPlan = thread.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-1:turn:turn-plan-buffer",
    );
    expect(proposedPlan?.planMarkdown).toBe("## Buffered plan\n\n- first\n- second");
  });

  it("buffers assistant deltas when assistant streaming is disabled", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-buffered",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        streamKind: "assistant_text",
        delta: "buffer me",
      },
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      midThread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-buffered",
      ),
    ).toBe(false);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered",
    );
    expect(message?.text).toBe("buffer me");
    expect(message?.streaming).toBe(false);
  });

  it("flushes buffered assistant text at interactive request boundaries", async () => {
    const cases = [
      {
        name: "approval request",
        suffix: "request-flush",
        text: "visible before approval",
        boundary: (now: string) => ({
          type: "request.opened" as const,
          eventId: asEventId("evt-request-opened-buffered-request-flush"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-buffered-request-flush"),
          requestId: ApprovalRequestId.make("req-buffered-request-flush"),
          payload: { requestType: "command_execution_approval" as const, detail: "pwd" },
        }),
      },
      {
        name: "user input request",
        suffix: "user-input-flush",
        text: "visible before user input",
        boundary: (now: string) => ({
          type: "user-input.requested" as const,
          eventId: asEventId("evt-user-input-requested-buffered-user-input-flush"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-buffered-user-input-flush"),
          requestId: ApprovalRequestId.make("req-buffered-user-input-flush"),
          payload: {
            questions: [
              {
                id: "choice",
                header: "Choice",
                question: "Pick one",
                options: [{ label: "A", description: "Option A" }],
              },
            ],
          },
        }),
      },
    ];

    for (const testCase of cases) {
      const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
      const now = "2026-01-01T00:00:00.000Z";
      const turnId = `turn-buffered-${testCase.suffix}`;
      const itemId = `item-buffered-${testCase.suffix}`;

      harness.emit({
        type: "turn.started",
        eventId: asEventId(`evt-turn-started-buffered-${testCase.suffix}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId(turnId),
      });
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === turnId,
      );

      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-message-delta-buffered-${testCase.suffix}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId(turnId),
        itemId: asItemId(itemId),
        payload: { streamKind: "assistant_text", delta: testCase.text },
      });
      harness.emit(testCase.boundary(now));

      const messageId = `assistant:${itemId}`;
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === messageId && !message.streaming && message.text === testCase.text,
        ),
      );
      const message = thread.messages.find(
        (entry: ProviderRuntimeTestMessage) => entry.id === messageId,
      );
      expect(message?.streaming, testCase.name).toBe(false);
    }
  });

  it("does not create assistant segments for whitespace-only buffered text at approval boundaries", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const startedAt = "2026-03-28T06:28:00.000Z";
    const pausedAt = "2026-03-28T06:28:01.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-whitespace-request",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
      itemId: asItemId("item-buffered-whitespace-request"),
      payload: {
        streamKind: "assistant_text",
        delta: "\n\n\n",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
      requestId: ApprovalRequestId.make("req-buffered-whitespace-request"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.requested",
      ),
    );
    expect(
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-whitespace-request",
      ),
    ).toBe(false);
  });

  it("starts a new buffered assistant message segment after approval and completes without duplication", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const startedAt = "2026-03-28T06:07:00.000Z";
    const pausedAt = "2026-03-28T06:07:01.000Z";
    const resumedAt = "2026-03-28T06:07:02.000Z";
    const completedAt = "2026-03-28T06:07:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-request-append",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-request-append-initial"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        streamKind: "assistant_text",
        delta: "first half",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      requestId: ApprovalRequestId.make("req-buffered-request-append"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-request-append" &&
          !message.streaming &&
          message.text === "first half",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-request-append-followup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: resumedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        streamKind: "assistant_text",
        delta: " second half",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: completedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-request-append:segment:1" &&
          !message.streaming &&
          message.text === " second half",
      ),
    );
    const firstMessage = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered-request-append",
    );
    const resumedMessage = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-buffered-request-append:segment:1",
    );
    expect(firstMessage?.text).toBe("first half");
    expect(firstMessage?.streaming).toBe(false);
    expect(resumedMessage?.text).toBe(" second half");
    expect(resumedMessage?.streaming).toBe(false);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId.startsWith("assistant:item-buffered-request-append"),
    );
    expect(assistantEvents).toHaveLength(4);
    expect(assistantEvents[0]?.payload.streaming).toBe(true);
    expect(assistantEvents[0]?.payload.text).toBe("first half");
    expect(assistantEvents[1]?.payload.streaming).toBe(false);
    expect(assistantEvents[1]?.payload.text).toBe("");
    expect(assistantEvents[2]?.payload.messageId).toBe(
      "assistant:item-buffered-request-append:segment:1",
    );
    expect(assistantEvents[2]?.payload.streaming).toBe(true);
    expect(assistantEvents[2]?.payload.text).toBe(" second half");
    expect(assistantEvents[3]?.payload.messageId).toBe(
      "assistant:item-buffered-request-append:segment:1",
    );
    expect(assistantEvents[3]?.payload.streaming).toBe(false);
    expect(assistantEvents[3]?.payload.text).toBe("");
  });

  it("starts a new streaming assistant message segment after approval", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const startedAt = "2026-03-28T07:00:00.000Z";
    const pausedAt = "2026-03-28T07:00:01.000Z";
    const resumedAt = "2026-03-28T07:00:02.000Z";
    const completedAt = "2026-03-28T07:00:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-request-segment",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-request-segment-initial"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        streamKind: "assistant_text",
        delta: "before approval",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      requestId: ApprovalRequestId.make("req-streaming-request-segment"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment" &&
          !message.streaming &&
          message.text === "before approval",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-request-segment-followup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: resumedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        streamKind: "assistant_text",
        delta: " after approval",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: completedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment:segment:1" &&
          !message.streaming &&
          message.text === " after approval",
      ),
    );
    expect(
      thread.messages.find(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment",
      )?.text,
    ).toBe("before approval");
    expect(
      thread.messages.find(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment:segment:1",
      )?.text,
    ).toBe(" after approval");
  });

  it("streams assistant deltas when thread.turn.start requests streaming mode", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-streaming-mode"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("message-streaming-mode"),
          role: "user",
          text: "stream please",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-mode",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
      itemId: asItemId("item-streaming-mode"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello live",
      },
    });

    const liveThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-mode" &&
          message.streaming &&
          message.text === "hello live",
      ),
    );
    const liveMessage = liveThread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
    );
    expect(liveMessage?.streaming).toBe(true);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
      itemId: asItemId("item-streaming-mode"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "hello live",
      },
    });

    const finalThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-mode" && !message.streaming,
      ),
    );
    const finalMessage = finalThread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
    );
    expect(finalMessage?.text).toBe("hello live");
    expect(finalMessage?.streaming).toBe(false);
  });

  it("coalesces streaming assistant deltas after the first visible bytes", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-streaming-coalesce");
    const itemId = asItemId("item-streaming-coalesce");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-streaming-coalesce-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-coalesce",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-streaming-coalesce-first"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "first",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-coalesce" &&
          message.streaming &&
          message.text === "first",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-streaming-coalesce-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: " buffered",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-streaming-coalesce-buffered-more"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: " more",
      },
    });
    await harness.drain();
    const beforeCompletion = (await harness.readModel()).threads.find(
      (entry) => entry.id === "thread-1",
    );
    expect(
      beforeCompletion?.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-streaming-coalesce",
      )?.text,
    ).toBe("first");

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-streaming-coalesce-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const finalThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-coalesce" && !message.streaming,
      ),
    );
    const finalMessage = finalThread.messages.find(
      (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-streaming-coalesce",
    );
    expect(finalMessage?.text).toBe("first buffered more");
    expect(finalMessage?.streaming).toBe(false);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "assistant:item-streaming-coalesce",
    );
    expect(assistantEvents.map((event) => [event.payload.streaming, event.payload.text])).toEqual([
      [true, "first"],
      [true, " buffered more"],
      [false, ""],
    ]);
  });

  it("spills oversized buffered deltas and still finalizes full assistant text", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const oversizedText = "x".repeat(40_000);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffer-spill",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        streamKind: "assistant_text",
        delta: oversizedText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffer-spill" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffer-spill",
    );
    expect(message?.text.length).toBe(oversizedText.length);
    expect(message?.text).toBe(oversizedText);
    expect(message?.streaming).toBe(false);
  });

  it("does not duplicate assistant completion when item.completed is followed by turn.completed", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-complete-dedup",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        streamKind: "assistant_text",
        delta: "done",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      payload: {
        state: "completed",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session?.activeTurnId === null &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-complete-dedup" && !message.streaming,
        ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const completionEvents = events.filter((event) => {
      if (event.type !== "thread.message-sent") {
        return false;
      }
      return (
        event.payload.messageId === "assistant:item-complete-dedup" &&
        event.payload.streaming === false
      );
    });
    expect(completionEvents).toHaveLength(1);
  });

  it("finalizes assistant output without closing the active provider turn", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-provider-idle");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "running" && thread.session?.status === "running",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-assistant-delta-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-provider-idle"),
      payload: {
        streamKind: "assistant_text",
        delta: "I am still working.",
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-assistant-completed-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-provider-idle"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const finalizedOutput = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-provider-idle" && !message.streaming,
        ),
    );
    expect(finalizedOutput.latestTurn?.state).toBe("running");
    expect(finalizedOutput.session?.status).toBe("running");

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-idle-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "idle",
      },
    });

    const runningAfterIdle = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );
    expect(runningAfterIdle.session?.status).toBe("running");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:04.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      payload: {
        state: "completed",
      },
    });

    const completed = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "completed" &&
        thread.latestTurn.completedAt === "2026-01-01T00:00:04.000Z" &&
        thread.session?.status === "ready",
    );
    expect(completed.latestTurn?.state).toBe("completed");
  });

  it("keeps a running turn open when provider diff metadata arrives before turn completion", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-provider-diff-midturn");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-provider-diff-midturn"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running",
    );

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-provider-diff-midturn"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-provider-diff-midturn"),
      payload: {
        unifiedDiff: "diff --git a/file.txt b/file.txt\n+hello\n",
      },
    });

    const stillRunning = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );

    expect(stillRunning.latestTurn?.state).toBe("running");
    expect(stillRunning.latestTurn?.completedAt).toBeNull();
  });

  it("preserves completed latest turn state when same-turn provider content arrives late", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-provider-work-after-completed");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-work-after-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "running" && thread.session?.status === "running",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-work-after-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      payload: {
        state: "completed",
      },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "completed" && thread.session?.status === "ready",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-content-after-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-after-completed"),
      payload: {
        streamKind: "assistant_text",
        delta: "Still working.",
      },
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));

    expect(thread?.latestTurn?.turnId).toBe(turnId);
    expect(thread?.latestTurn?.state).toBe("completed");
    expect(thread?.latestTurn?.completedAt).not.toBeNull();
    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(
      thread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-after-completed",
      ),
    ).toBe(true);
  });

  it("reopens active turn state when provider content arrives after a stale idle transition", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-reopen-after-idle");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-reopen-after-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.state === "running" &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-idle-reopen-after-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "idle",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-content-reopen-after-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-reopen-after-idle"),
      payload: {
        streamKind: "assistant_text",
        delta: "Still streaming.",
      },
    });

    const reopened = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );
    expect(reopened.session?.status).toBe("running");
    expect(reopened.latestTurn?.state).toBe("running");
  });

  it.each([
    { provider: "codex", expectedSessionApproval: true },
    { provider: "opencode", expectedSessionApproval: true },
    { provider: "claudeAgent", expectedSessionApproval: false },
    { provider: "claudeAgent", supportsSessionApproval: false, expectedSessionApproval: false },
    { provider: "claudeAgent", supportsSessionApproval: true, expectedSessionApproval: true },
  ])("projects approval actions for $provider ($supportsSessionApproval)", async (testCase) => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const decision = testCase.expectedSessionApproval ? "acceptForSession" : "accept";

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened"),
      provider: ProviderDriverKind.make(testCase.provider),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-open"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
        ...(testCase.supportsSessionApproval !== undefined
          ? { supportsSessionApproval: testCase.supportsSessionApproval }
          : {}),
      },
    });

    harness.emit({
      type: "request.resolved",
      eventId: asEventId("evt-request-resolved"),
      provider: ProviderDriverKind.make(testCase.provider),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-open"),
      payload: {
        requestType: "command_execution_approval",
        decision,
      },
    });

    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.requested",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.resolved",
        ),
    );

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const requested = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-opened",
    );
    const requestedPayload =
      requested?.payload && typeof requested.payload === "object"
        ? (requested.payload as Record<string, unknown>)
        : undefined;
    expect(requestedPayload?.requestKind).toBe("command");
    expect(requestedPayload?.requestType).toBe("command_execution_approval");
    expect(requestedPayload?.supportsSessionApproval).toBe(testCase.expectedSessionApproval);

    const resolved = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolvedPayload?.requestKind).toBe("command");
    expect(resolvedPayload?.requestType).toBe("command_execution_approval");
    expect(resolvedPayload?.decision).toBe(decision);
  });

  it("maps runtime.error into errored session state", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-3"),
      payload: {
        message: "runtime exploded",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "runtime exploded" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-runtime-error",
        ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-runtime-error",
    );
    const activityPayload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime exploded");
    expect(activity?.kind).toBe("runtime.error");
    expect(activityPayload?.message).toBe("runtime exploded");
  });

  it.each(["runtime.error", "runtime.warning"] as const)(
    "shows the bounded native safety finding without exposing continuation metadata (%s)",
    async (type) => {
      const harness = await createHarness();
      harness.emit({
        type,
        eventId: asEventId("evt-safety-finding"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-3"),
        payload: {
          message: "Blocked by provider safety systems.",
          detail: {
            error: {
              codexErrorInfo: "misalignmentPolicyViolation",
              misalignment: {
                detailedExplanation: "A private document may have been sent to another service.",
                steer: { message: "DO NOT EXECUTE THIS INSTRUCTION" },
                reviewTarget: "opaque-review-token",
              },
            },
          },
        },
      });
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-safety-finding",
        ),
      );
      const activity = thread.activities.find(
        (entry: ProviderRuntimeTestActivity) => entry.id === "evt-safety-finding",
      );
      expect(activity?.summary).toBe(
        type === "runtime.error" ? "Provider safety block" : "Subagent safety block",
      );
      expect(JSON.stringify(activity?.payload)).toContain("A private document may have been sent");
      if (type === "runtime.error") {
        expect(JSON.stringify(activity?.payload)).toContain(
          "Repeating the prompt does not clear this block",
        );
        expect(thread.session?.status).toBe("error");
      } else {
        expect(thread.session?.status).not.toBe("error");
      }
      expect(JSON.stringify(activity?.payload)).not.toContain("DO NOT EXECUTE");
      expect(JSON.stringify(activity?.payload)).not.toContain("opaque-review-token");
      expect(thread.session?.lastError ?? "").not.toContain("A private document");
    },
  );

  it("keeps completion-only safety findings in the exact thread activity, outside session errors", async () => {
    const harness = await createHarness();
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-completion-safety-finding"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-3"),
      payload: {
        state: "failed",
        errorMessage: "Codex ended this task after a provider safety review.",
      },
      raw: {
        source: "codex.app-server.notification",
        method: "turn/completed",
        payload: {
          turn: {
            error: {
              codexErrorInfo: "misalignmentPolicyViolation",
              misalignment: {
                detailedExplanation: "A private document may have been sent to another service.",
                steer: { message: "DO NOT EXECUTE THIS INSTRUCTION" },
                reviewTarget: "opaque-review-token",
              },
            },
          },
        },
      },
    });
    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.lastError === "Codex ended this task after a provider safety review." &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-completion-safety-finding",
        ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-completion-safety-finding",
    );
    expect(activity?.summary).toBe("Provider safety block");
    expect(activity?.turnId).toBe("turn-3");
    expect(JSON.stringify(activity?.payload)).toContain("A private document may have been sent");
    expect(JSON.stringify(activity?.payload)).not.toContain("DO NOT EXECUTE");
    expect(JSON.stringify(activity?.payload)).not.toContain("opaque-review-token");
    expect(thread.session?.lastError).not.toContain("A private document");
    expect(thread.session?.status).toBe("error");
  });

  it("keeps the session running and records transient retry warnings during an active turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-warning-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {},
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-warning-runtime"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {
        message: "Reconnecting... 2/5",
        detail: {
          willRetry: true,
        },
      },
    });
    await harness.drain();

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session?.activeTurnId === "turn-warning" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-warning-runtime",
        ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-warning-runtime",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.activeTurnId).toBe("turn-warning");
    expect(thread.session?.lastError).toBeNull();
    expect(activity?.kind).toBe("runtime.warning");
    expect(activity?.summary).toBe("Provider transport retrying");
    expect(payload?.message).toBe("Reconnecting... 2/5");
    expect(payload?.retrying).toBe(true);
  });

  it("keeps pending turn starts busy across provider ready and idle startup events", async () => {
    const harness = await createHarness();
    const requestedAt = "2026-01-01T00:00:00.000Z";
    const startedAt = "2026-01-01T00:00:05.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-pending-start-lifecycle"),
        threadId: asThreadId("thread-1"),
        message: {
          messageId: asMessageId("msg-pending-start-lifecycle"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: requestedAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "starting" && entry.session?.activeTurnId === null,
    );

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-pending-start-session-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      message: "session started",
    });
    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-pending-start-session-ready"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "ready",
      },
    });
    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-pending-start-thread-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-pending-start-thread-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:04.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "idle",
      },
    });
    await harness.drain();

    const stillStarting = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "starting" && entry.session?.activeTurnId === null,
    );
    expect(stillStarting.session?.status).toBe("starting");
    expect(stillStarting.session?.activeTurnId).toBeNull();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-pending-start-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-pending-start"),
      payload: {},
    });

    const running = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session?.activeTurnId === "turn-pending-start" &&
        entry.latestTurn?.turnId === "turn-pending-start",
    );
    expect(running.latestTurn?.requestedAt).toBe(requestedAt);
    expect(running.latestTurn?.startedAt).toBe(startedAt);
  });

  it("projects an ordinary turn start without reading the live session inventory", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-ordinary");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-ordinary-provider-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      payload: {},
    });

    await waitForThread(harness.readModel, (entry) => entry.session?.activeTurnId === turnId);
    expect(harness.countSessionInventoryReads()).toBe(0);
  });

  it("lets Codex turn.started repair a provisional ACK active turn id", async () => {
    const harness = await createHarness();
    const provisionalTurnId = asTurnId("turn-provisional-ack");
    const concreteTurnId = asTurnId("turn-provider-active");
    const sessionAt = "2026-01-01T00:00:01.000Z";
    const startedAt = "2026-01-01T00:00:02.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-provisional-active"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: provisionalTurnId,
          updatedAt: sessionAt,
          lastError: null,
        },
        createdAt: sessionAt,
      }),
    );
    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" && entry.session.activeTurnId === provisionalTurnId,
    );

    const runtimeSession = {
      provider: ProviderDriverKind.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: asThreadId("thread-1"),
      createdAt: sessionAt,
      updatedAt: startedAt,
      activeTurnId: concreteTurnId,
    } as const;
    harness.setProviderSession({
      ...runtimeSession,
      providerInstanceId: ProviderInstanceId.make("other-codex-instance"),
    });
    const unrelatedActivity = asEventId("evt-unrelated-provider-work");
    harness.emit({
      type: "item.started",
      eventId: unrelatedActivity,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: concreteTurnId,
      payload: { itemType: "command_execution", status: "in_progress", title: "Command run" },
    });
    const stillProvisional = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === unrelatedActivity),
    );
    expect(stillProvisional.session?.activeTurnId).toBe(provisionalTurnId);
    expect(harness.countSessionInventoryReads()).toBe(1);

    harness.setProviderSession({
      ...runtimeSession,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-concrete-provider-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: concreteTurnId,
      payload: {},
    });

    const repaired = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session.activeTurnId === concreteTurnId &&
        entry.latestTurn?.turnId === concreteTurnId,
    );

    expect(repaired.latestTurn?.startedAt).toBe(startedAt);
    expect(harness.countSessionInventoryReads()).toBe(2);
  });

  it("repairs a stale projected Codex active turn from provider-owned active work", async () => {
    const harness = await createHarness();
    const staleTurnId = asTurnId("turn-stale-projection");
    const concreteTurnId = asTurnId("turn-provider-work");
    const sessionAt = "2026-01-01T00:00:01.000Z";
    const workAt = "2026-01-01T00:00:03.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stale-active"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: staleTurnId,
          updatedAt: sessionAt,
          lastError: null,
        },
        createdAt: sessionAt,
      }),
    );
    await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running" && entry.session.activeTurnId === staleTurnId,
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: asThreadId("thread-1"),
      createdAt: sessionAt,
      updatedAt: workAt,
      activeTurnId: concreteTurnId,
    });

    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-concrete-provider-work"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: workAt,
      threadId: asThreadId("thread-1"),
      turnId: concreteTurnId,
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Command run",
        detail: "echo ok",
      },
    });

    const repaired = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session.activeTurnId === concreteTurnId &&
        entry.latestTurn?.turnId === concreteTurnId &&
        entry.activities.some((activity) => activity.turnId === concreteTurnId),
    );

    expect(repaired.latestTurn?.startedAt).toBe(workAt);
    expect(repaired.activities.some((activity) => activity.turnId === concreteTurnId)).toBe(true);
  });

  it("treats a provider tool heartbeat as provider-owned active work", async () => {
    const harness = await createHarness();
    const staleTurnId = asTurnId("turn-stale-tool-heartbeat");
    const concreteTurnId = asTurnId("turn-provider-tool-heartbeat");
    const sessionAt = "2026-01-01T00:00:01.000Z";
    const heartbeatAt = "2026-01-01T00:00:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-stale-provider-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: sessionAt,
      threadId: asThreadId("thread-1"),
      turnId: staleTurnId,
      payload: {},
    });
    await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running" && entry.session.activeTurnId === staleTurnId,
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: asThreadId("thread-1"),
      createdAt: sessionAt,
      updatedAt: heartbeatAt,
      activeTurnId: concreteTurnId,
    });

    harness.emit({
      type: "tool.progress",
      eventId: asEventId("evt-provider-tool-heartbeat"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: heartbeatAt,
      threadId: asThreadId("thread-1"),
      turnId: concreteTurnId,
      payload: {
        toolUseId: "tool-heartbeat-1",
        toolName: "Bash",
        elapsedSeconds: 30,
      },
    });

    const repaired = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session.activeTurnId === concreteTurnId &&
        entry.latestTurn?.turnId === concreteTurnId &&
        entry.latestTurn.state === "running",
    );

    expect(repaired.latestTurn?.startedAt).toBe(heartbeatAt);
    expect(
      repaired.activities.some((activity) => activity.id === "evt-provider-tool-heartbeat"),
    ).toBe(false);
  });

  it("maps session/thread lifecycle and item.started into session/activity projections", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      message: "session started",
    });
    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-tool-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-9"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Read file",
        detail: "/tmp/file.ts",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
        ),
    );

    expect(thread.session?.status).toBe("ready");
    expect(
      thread.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
      ),
    ).toBe(true);
  });

  it("consumes P1 runtime events into thread metadata, diff checkpoints, and activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.metadata.updated",
      eventId: asEventId("evt-thread-metadata-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        name: "Renamed by provider",
        metadata: { source: "provider" },
      },
    });

    harness.emit({
      type: "turn.plan.updated",
      eventId: asEventId("evt-turn-plan-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        explanation: "Working through the plan",
        plan: [
          { step: "Inspect files", status: "completed" },
          { step: "Apply patch", status: "in_progress" },
        ],
      },
    });

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-item-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-tool"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Run tests",
        detail: "yarn test",
        data: { pid: 123 },
      },
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-runtime-warning"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        message: "Provider got slow",
        detail: { latencyMs: 1500 },
      },
    });

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-assistant"),
      payload: {
        unifiedDiff: "diff --git a/file.txt b/file.txt\n+hello\n",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.title === "Renamed by provider" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "turn.plan.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "runtime.warning",
        ) &&
        entry.checkpoints.some(
          (checkpoint: ProviderRuntimeTestCheckpoint) => checkpoint.turnId === "turn-p1",
        ),
    );

    expect(thread.title).toBe("Renamed by provider");

    const planActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-turn-plan-updated",
    );
    const planPayload =
      planActivity?.payload && typeof planActivity.payload === "object"
        ? (planActivity.payload as Record<string, unknown>)
        : undefined;
    expect(planActivity?.kind).toBe("turn.plan.updated");
    expect(Array.isArray(planPayload?.plan)).toBe(true);

    const toolUpdate = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-item-updated",
    );
    const toolUpdatePayload =
      toolUpdate?.payload && typeof toolUpdate.payload === "object"
        ? (toolUpdate.payload as Record<string, unknown>)
        : undefined;
    expect(toolUpdate?.kind).toBe("tool.updated");
    expect(toolUpdatePayload?.itemType).toBe("command_execution");
    expect(toolUpdatePayload?.status).toBe("in_progress");

    const warning = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-runtime-warning",
    );
    const warningPayload =
      warning?.payload && typeof warning.payload === "object"
        ? (warning.payload as Record<string, unknown>)
        : undefined;
    expect(warning?.kind).toBe("runtime.warning");
    expect(warningPayload?.message).toBe("Provider got slow");

    const checkpoint = thread.checkpoints.find(
      (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-p1",
    );
    expect(checkpoint?.status).toBe("missing");
    expect(checkpoint?.assistantMessageId).toBe("assistant:item-p1-assistant");
    expect(checkpoint?.checkpointRef).toBe("provider-diff:evt-turn-diff-updated");
  });

  function accountingObservation(
    revision: number,
    inputTokens: number,
    cursor: number,
    scopeId = "ed7565a6-cc35-4cb2-82dd-ac01032cdc31",
  ) {
    return attachProviderDaemonRuntimeEventCursor(
      {
        eventId: asEventId(`evt-accounting-${revision}-${cursor}`),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T12:00:00.000Z",
        type: "thread.usage-accounting.updated",
        payload: {
          scopeId,
          revision,
          completeness: "complete",
          models: [
            {
              model: "gpt-5-codex",
              inputTokens,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 0,
              reasoningOutputTokens: 0,
            },
          ],
        },
      },
      cursor,
    );
  }

  const readAccountingInput = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ inputTokens: number }>`
      SELECT json_extract(model_json, '$.inputTokens') AS "inputTokens"
      FROM usage_accounting_days
    `;
    return rows.map((row) => row.inputTokens);
  });

  const readAccountingCursor = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ cursor: number }>`
      SELECT last_applied_sequence AS cursor FROM projection_state
      WHERE projector = ${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR}
    `;
    return rows[0]?.cursor;
  });

  const failSecondAccountingRevision = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TRIGGER usage_accounting_fixture_failure
      BEFORE INSERT ON usage_accounting_checkpoints
      WHEN NEW.revision = 2
      BEGIN
        SELECT RAISE(ABORT, 'synthetic accounting checkpoint failure');
      END
    `;
  });

  const recoverAccountingWrites = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TRIGGER usage_accounting_fixture_failure`;
  });

  async function emitAccountingFence(
    harness: Awaited<ReturnType<typeof createHarness>>,
    cursor: number,
  ) {
    const message = `chat followed accounting at cursor ${cursor}`;
    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          eventId: asEventId(`evt-accounting-fence-${cursor}`),
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T12:00:00.000Z",
          type: "runtime.error",
          payload: { message },
        },
        cursor,
      ),
    );
    await waitForThread(harness.readModel, (thread) => thread.session?.lastError === message);
    await harness.drain();
  }

  it("advances over an ordered tail quarantine receipt without a later event or provider action", async () => {
    const harness = await createHarness();
    const before = await harness.readModel();
    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          provider: ProviderDriverKind.make("provider-daemon"),
          threadId: asThreadId("provider-daemon-quarantine"),
          eventId: asEventId("provider-daemon-quarantine-8001-durable"),
          createdAt: "2026-01-01T12:00:00.000Z",
          type: "runtime.warning",
          payload: {
            message: "Quarantined",
            detail: { category: "provider-daemon-quarantine-gap" },
          },
        },
        8001,
      ),
    );
    await vi.waitFor(async () => expect(await harness.run(readAccountingCursor)).toBe(8001));
    expect((await harness.readModel()).snapshotSequence).toBe(before.snapshotSequence);
  });

  it("isolates reused item IDs and frees a quiet buffer while another thread crosses retention", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const createdAt = "2026-01-01T12:00:00.000Z";
    const other = asThreadId("thread-second");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-second"),
        threadId: other,
        projectId: asProjectId("project-1"),
        title: "Other",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    const identity = {
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      turnId: asTurnId("common-turn"),
    };
    const first = { ...identity, threadId: asThreadId("thread-1") };
    const second = { ...identity, threadId: other };
    const emit = (event: ProviderRuntimeEvent, cursor: number) =>
      harness.emit(attachProviderDaemonRuntimeEventCursor(event, cursor));
    for (const [index, thread] of [first, second].entries()) {
      emit(
        { ...thread, type: "turn.started", payload: {}, eventId: asEventId("start-" + index) },
        1000 + index * 2,
      );
      emit(
        {
          ...thread,
          type: "content.delta",
          itemId: RuntimeItemId.make("reused"),
          payload: { streamKind: "assistant_text", delta: index === 0 ? "quiet" : "busy" },
          eventId: asEventId("part-" + index),
        },
        1001 + index * 2,
      );
    }
    emit(
      {
        ...first,
        type: "turn.proposed.delta",
        eventId: asEventId("private-plan"),
        payload: { delta: "private draft" },
      },
      1102,
    );
    emit(
      {
        ...second,
        type: "turn.completed",
        eventId: asEventId("finish-busy"),
        payload: { state: "completed" },
      },
      50100,
    );
    await vi.waitFor(async () => expect(await harness.run(readAccountingCursor)).toBe(50100));
    const busy = await waitForThread(
      harness.readModel,
      (t) => t.session?.status === "ready",
      2000,
      other,
    );
    expect(busy.messages.map((m) => m.text)).toEqual(["busy"]);
    const quiet = await waitForThread(harness.readModel, (t) => t.messages.length === 1);
    expect(quiet.messages[0]?.text).toBe("quiet");
    expect(quiet.proposedPlans).toEqual([]);
    expect(quiet.session?.status).toBe("running");
    // Spilling explicitly evicts memory, exercising the same cold read as a
    // long wait for input without needing to change the wall clock.
    emit(
      {
        ...first,
        type: "turn.proposed.delta",
        eventId: asEventId("plan-continuation"),
        payload: { delta: " after idle" },
      },
      50101,
    );
    emit(
      {
        ...first,
        type: "turn.completed",
        eventId: asEventId("finish-quiet"),
        payload: { state: "completed" },
      },
      51100,
    );
    const done = await waitForThread(harness.readModel, (t) => t.session?.status === "ready");
    expect(done.messages.map((m) => m.text)).toEqual(["quiet"]);
    expect(done.proposedPlans.map((plan) => plan.planMarkdown)).toEqual([
      "private draft after idle",
    ]);
    expect(
      await harness.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql`SELECT plan_id FROM provider_pending_plans`;
        }),
      ),
    ).toEqual([]);
  });

  it.each(["idle", "switch", "abort", "stale-exit"] as const)(
    "keeps pending tokens in order across %s",
    async (mode) => {
      const harness = await createHarness({
        serverSettings: { enableAssistantStreaming: mode !== "switch" },
      });
      const base = {
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("held-open"),
        createdAt: "2026-01-01T00:00:01.000Z",
      };
      const emit = (text: string, cursor: number) =>
        harness.emit(
          attachProviderDaemonRuntimeEventCursor(
            {
              ...base,
              type: "content.delta",
              itemId: RuntimeItemId.make("stable-item"),
              eventId: asEventId("held-" + cursor),
              payload: { streamKind: "assistant_text", delta: text },
            },
            cursor,
          ),
        );
      harness.emit({
        ...base,
        type: "turn.started",
        eventId: asEventId("held-start"),
        payload: {},
      });
      emit("A", 2001);
      emit("B", 2002);
      await vi.waitFor(async () =>
        expect(await harness.run(readAccountingCursor)).toBe(mode === "switch" ? 2000 : 2001),
      );
      await harness.drain();
      if (mode === "switch") {
        await harness.run(
          Effect.flatMap(Effect.service(ServerSettingsService), (s) =>
            s.updateSettings({ enableAssistantStreaming: true }),
          ),
        );
      }
      if (mode === "stale-exit") {
        harness.setProviderSession({
          provider: base.provider,
          threadId: base.threadId,
          activeTurnId: base.turnId,
          status: "running",
          runtimeMode: "approval-required",
          createdAt: base.createdAt,
          updatedAt: base.createdAt,
        });
        harness.emit({
          ...base,
          providerInstanceId: ProviderInstanceId.make("other-codex-instance"),
          type: "turn.aborted",
          eventId: asEventId("foreign-abort"),
          payload: { reason: "unrelated" },
        });
        harness.emit({
          provider: base.provider,
          threadId: base.threadId,
          createdAt: base.createdAt,
          type: "session.exited",
          eventId: asEventId("stale-exit"),
          payload: {},
        });
        await vi.waitFor(() => expect(harness.countSessionInventoryReads()).toBeGreaterThan(0));
        await harness.drain();
        const current = (await harness.readModel()).threads.find((t) => t.id === base.threadId);
        expect(current?.session?.status).toBe("running");
        expect(current?.messages.map((m) => [m.text, m.streaming])).toEqual([["A", true]]);
      }
      const now = Date.now;
      const time = vi.spyOn(Date, "now").mockImplementation(() => now() + 3 * 3600_000);
      try {
        if (mode === "abort") {
          harness.emit(
            attachProviderDaemonRuntimeEventCursor(
              {
                ...base,
                type: "turn.aborted",
                eventId: asEventId("held-abort"),
                payload: { reason: "cancelled" },
              },
              2003,
            ),
          );
        } else {
          emit("C", 2003);
          harness.emit(
            attachProviderDaemonRuntimeEventCursor(
              {
                ...base,
                type: "turn.completed",
                eventId: asEventId("held-end"),
                payload: { state: "completed" },
              },
              2004,
            ),
          );
        }
        await waitForThread(
          harness.readModel,
          (t) => t.session?.status === (mode === "abort" ? "interrupted" : "ready"),
        );
        await harness.drain();
        const thread = (await harness.readModel()).threads.find((t) => t.id === base.threadId);
        expect(thread?.messages.map((m) => [m.text, m.streaming])).toEqual([
          [mode === "abort" ? "AB" : "ABC", false],
        ]);
      } finally {
        time.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "does not append committed B twice after a crash (exact final %s)",
    async (exact) => {
      const scope = await Effect.runPromise(Scope.make("sequential"));
      onTestFinished(async () => {
        await stopHarness();
        await Effect.runPromise(Scope.close(scope, Exit.void));
      });
      const persistence = Layer.succeedContext(
        await Effect.runPromise(Layer.build(SqlitePersistenceMemory).pipe(Scope.provide(scope))),
      );
      const options = { persistence, serverSettings: { enableAssistantStreaming: true } };
      const base = {
        threadId: asThreadId("thread-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T12:00:01.000Z",
        turnId: asTurnId("turn-regroup"),
      };
      const delta = (cursor: number, text: string) =>
        attachProviderDaemonRuntimeEventCursor(
          {
            ...base,
            type: "content.delta",
            itemId: RuntimeItemId.make("regroup"),
            eventId: asEventId("piece-" + cursor),
            payload: { streamKind: "assistant_text", delta: text },
          },
          cursor,
        );
      const pin = attachProviderDaemonRuntimeEventCursor(
        {
          ...base,
          type: "turn.proposed.delta",
          eventId: asEventId("uncommitted-plan"),
          payload: { delta: "private" },
        },
        2002,
      );
      const first = await createHarness(options);
      first.emit(
        attachProviderDaemonRuntimeEventCursor(
          { ...base, eventId: asEventId("regroup-start"), type: "turn.started", payload: {} },
          2000,
        ),
      );
      first.emit(delta(2001, "A"));
      first.emit(pin);
      first.emit(delta(2003, "B"));
      const boundary = exact
        ? attachProviderDaemonRuntimeEventCursor(
            exactCodexCompletion({
              turnId: base.turnId,
              eventId: "regroup-exact",
              itemId: asItemId("regroup"),
              text: "AB",
              createdAt: base.createdAt,
            }),
            2004,
          )
        : delta(2004, "C\n");
      await waitForThread(first.readModel, (t) => t.messages[0]?.text === "A");
      await first.drain();
      const originalNow = Date.now;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => originalNow() + 3 * 3600_000);
      try {
        first.emit(boundary);
        await waitForThread(
          first.readModel,
          (t) =>
            t.messages[0]?.text === (exact ? "AB" : "ABC\n") && t.messages[0]?.streaming === !exact,
        );
      } finally {
        clock.mockRestore();
      }
      await stopHarness();
      const next = await createHarness(options);
      expect(await next.run(readAccountingCursor)).toBe(2001);
      next.emit(pin);
      next.emit(delta(2003, "B"));
      next.emit(boundary);
      if (exact) {
        next.emit(
          attachProviderDaemonRuntimeEventCursor(
            {
              ...base,
              type: "turn.completed",
              eventId: asEventId("regroup-finish"),
              payload: { state: "completed" },
            },
            2005,
          ),
        );
        const settled = await waitForThread(next.readModel, (t) => t.session?.status === "ready");
        expect(settled.messages.map((m) => m.text)).toEqual(["AB"]);
        return;
      }
      next.emit(delta(2005, "D\n"));
      const done = await waitForThread(
        next.readModel,
        (t) => t.messages[0]?.text.endsWith("D\n") === true,
      );
      expect(done.messages.map((m) => m.text)).toEqual(["ABC\nD\n"]);
    },
  );

  it("cleans up only the aborted turn's spilled plan after reopening storage", async () => {
    const scope = await Effect.runPromise(Scope.make("sequential"));
    onTestFinished(async () => {
      await stopHarness();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    });
    const storage = await Effect.runPromise(
      Layer.build(SqlitePersistenceMemory).pipe(Scope.provide(scope)),
    );
    const plans = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{
        id: string;
      }>`SELECT plan_id AS id FROM provider_pending_plans ORDER BY plan_id`;
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO provider_pending_plans(plan_id, thread_id,through_cursor,markdown,created_at)
        VALUES ('plan:thread-1:turn:old', 'thread-1',1,'draft','2026-01-01T00:00:00.000Z'),
        ('plan:thread-1:turn:new', 'thread-1',2,'active','2026-01-01T00:00:00.000Z')`;
      }).pipe(Effect.provide(storage)),
    );
    const harness = await createHarness({ persistence: Layer.succeedContext(storage) });
    harness.emit({
      type: "turn.aborted",
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("old"),
      eventId: asEventId("abort-old"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: { reason: "cancelled" },
    });
    await vi.waitFor(async () =>
      expect(await harness.run(plans)).toEqual([{ id: "plan:thread-1:turn:new" }]),
    );
  });

  it.each([false, true])(
    "retries request display and resolution in order after a prolonged projection outage (failed shell read %s)",
    async (failRead) => {
      let failNext = false;
      let blocked = true;
      const harness = await createHarness({
        wrapThreadShellRead: (read) =>
          Effect.suspend(() => {
            if (!failNext) return read;
            failNext = false;
            return Effect.die(new Error("shell unavailable"));
          }),
        failDispatch: (command) => command.type === "thread.activity.append" && blocked,
      });
      const base = {
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:01.000Z",
        requestId: RuntimeRequestId.make("queued-display"),
      };
      failNext = failRead;
      harness.emit(
        attachProviderDaemonRuntimeEventCursor(
          {
            ...base,
            type: "request.opened",
            eventId: asEventId("open-pending"),
            payload: { requestType: "command_execution_approval" },
          },
          2001,
        ),
      );
      harness.emit({
        ...base,
        type: "request.resolved",
        eventId: asEventId("resolve-pending"),
        payload: { requestType: "command_execution_approval", decision: "decline" },
      });
      const queueSize = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql`SELECT command_id FROM provider_pending_activities`).length;
      });
      await vi.waitFor(async () => expect(await harness.run(queueSize)).toBe(2));
      expect(failNext).toBe(false);
      await vi.waitFor(() => expect(harness.rejectedCommands.length).toBeGreaterThan(1), {
        timeout: 3500,
      });
      blocked = false;
      await vi.waitFor(async () => expect(await harness.run(queueSize)).toBe(0), { timeout: 4000 });
      const thread = (await harness.readModel()).threads.find(
        (entry) => entry.id === base.threadId,
      );
      expect(
        thread?.activities.filter((row) => row.kind.startsWith("approval.")).map((row) => row.kind),
      ).toEqual(["approval.requested", "approval.resolved"]);
    },
  );

  it("isolates a rejected event durably without pinning the next projection", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: true },
      failDispatch: (command) =>
        command.type === "thread.message.assistant.delta" && command.delta === "bad",
    });
    for (const [cursor, delta] of [
      [2001, "bad"],
      [4001, "healthy"],
    ] as const) {
      harness.emit(
        attachProviderDaemonRuntimeEventCursor(
          {
            provider: ProviderDriverKind.make("codex"),
            createdAt: "2026-01-01T12:00:00.000Z",
            threadId: asThreadId("thread-1"),
            turnId: asTurnId("turn-isolated"),
            itemId: RuntimeItemId.make(`reply-${cursor}`),
            eventId: asEventId(`delta-${cursor}`),
            type: "content.delta",
            payload: { streamKind: "assistant_text", delta },
          },
          cursor,
        ),
      );
    }
    await vi.waitFor(async () => expect(await harness.run(readAccountingCursor)).toBe(4001), {
      timeout: 3500,
    });
    expect(
      await harness.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql`SELECT cursor, json_extract(event_json,'$.eventId') AS id FROM provider_projection_failures`;
        }),
      ),
    ).toMatchObject([{ cursor: 2001, id: "delta-2001" }]);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.messages.map((message) => message.text)).toContain("healthy");
  });

  it("keeps buffered assistant bytes replayable until a failed projection can commit", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const base = {
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T12:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-storage"),
      itemId: RuntimeItemId.make("item-storage"),
    };
    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          ...base,
          eventId: asEventId("buffered-start"),
          type: "content.delta",
          payload: { streamKind: "assistant_text", delta: "durable buffered text" },
        },
        2_001,
      ),
    );
    await harness.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER transient_message_error BEFORE INSERT ON projection_thread_messages
      BEGIN SELECT RAISE(ABORT, 'temporary fixture write failure'); END`;
      }),
    );
    await vi.waitFor(async () => expect(await harness.run(readAccountingCursor)).toBe(2_000));
    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          ...base,
          eventId: asEventId("buffered-final"),
          type: "item.completed",
          payload: { itemType: "assistant_message", status: "completed" },
        },
        5_001,
      ),
    );
    await Effect.runPromise(Effect.sleep(150));
    expect(await harness.run(readAccountingCursor)).toBe(2_000);
    await harness.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TRIGGER transient_message_error`;
      }),
    );
    await vi.waitFor(async () => expect(await harness.run(readAccountingCursor)).toBe(5_001), {
      timeout: 3_000,
    });
    const thread = (await harness.readModel()).threads.find(
      (thread) => thread.id === base.threadId,
    );
    expect(thread?.messages.filter((message) => message.role === "assistant")).toEqual([
      expect.objectContaining({ text: "durable buffered text", streaming: false }),
    ]);
  });

  it("holds the durable cursor at a failed final accounting write while chat proceeds, then settles replay after restart", async () => {
    const persistenceScope = await Effect.runPromise(Scope.make("sequential"));
    onTestFinished(async () => {
      await stopHarness();
      await Effect.runPromise(Scope.close(persistenceScope, Exit.void));
    });
    const context = await Effect.runPromise(
      Layer.build(SqlitePersistenceMemory).pipe(Scope.provide(persistenceScope)),
    );
    const persistence = Layer.succeedContext(context);
    const original = await createHarness({ persistence });
    original.emit(accountingObservation(1, 50, 1_000));
    await emitAccountingFence(original, 1_001);
    expect(await original.run(readAccountingInput)).toEqual([50]);

    await original.run(failSecondAccountingRevision);
    original.emit(accountingObservation(2, 100, 1_002));
    await emitAccountingFence(original, 9_000);
    expect(await original.run(readAccountingCursor)).toBe(1_000);
    expect(await original.run(readAccountingInput)).toEqual([50]);

    // Closing the worker must force only the committed prefix, so overlap
    // alone is not what recovers the final observation thousands of events back.
    await stopHarness();
    const restarted = await createHarness({ persistence });
    expect(await restarted.run(readAccountingCursor)).toBe(1_001);
    await restarted.run(recoverAccountingWrites);
    restarted.emit(accountingObservation(2, 100, 1_002));
    restarted.emit(accountingObservation(2, 100, 9_001));
    await emitAccountingFence(restarted, 9_002);
    expect(await restarted.run(readAccountingInput)).toEqual([100]);
    expect(await restarted.run(readAccountingCursor)).toBe(9_001);
  });

  it("retries a disabled watermark before any enabled revision and admits malformed observations without blocking chat", async () => {
    const harness = await createHarness();
    harness.emit(accountingObservation(1, 50, 1_000));
    await emitAccountingFence(harness, 1_001);
    expect(await harness.run(readAccountingInput)).toEqual([50]);

    const setCollection = (usageStatsEnabled: boolean) =>
      harness.run(
        Effect.flatMap(Effect.service(ServerSettingsService), (settings) =>
          settings.updateSettings({ usageStatsEnabled }),
        ),
      );

    await setCollection(false);
    await harness.run(failSecondAccountingRevision);
    harness.emit(accountingObservation(2, 100, 1_002));
    await emitAccountingFence(harness, 1_003);
    await setCollection(true);
    harness.emit(accountingObservation(3, 125, 1_004));
    await emitAccountingFence(harness, 9_000);
    expect(await harness.run(readAccountingInput)).toEqual([50]);
    expect(await harness.run(readAccountingCursor)).toBe(1_000);

    await harness.run(recoverAccountingWrites);
    await vi.waitFor(
      async () => {
        expect(await harness.run(readAccountingInput)).toEqual([75]);
        expect(await harness.run(readAccountingCursor)).toBe(9_000);
      },
      { timeout: 2_500, interval: 25 },
    );

    // A cumulative regression is a permanently invalid observation. It
    // should be skipped instead of leaving the otherwise healthy cursor held.
    harness.emit(accountingObservation(4, 120, 10_000));
    await emitAccountingFence(harness, 10_001);
    expect(await harness.run(readAccountingInput)).toEqual([75]);
    expect(await harness.run(readAccountingCursor)).toBe(10_000);
  });

  it("keeps chat and its checkpoint moving when accounting fills, then resumes from a safe baseline", async () => {
    const persistenceScope = await Effect.runPromise(Scope.make("sequential"));
    onTestFinished(async () => {
      await stopHarness();
      await Effect.runPromise(Scope.close(persistenceScope, Exit.void));
    });
    const context = await Effect.runPromise(
      Layer.build(SqlitePersistenceMemory).pipe(Scope.provide(persistenceScope)),
    );
    const persistence = Layer.succeedContext(context);
    const harness = await createHarness({ persistence });
    harness.emit(accountingObservation(1, 50, 1_000));
    await emitAccountingFence(harness, 1_001);

    await harness.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const settings = yield* ServerSettingsService;
        yield* settings.updateSettings({ usageStatsEnabled: false });
        yield* sql`
          CREATE TRIGGER usage_accounting_fixture_failure
          BEFORE INSERT ON usage_accounting_checkpoints
          BEGIN SELECT RAISE(ABORT, 'synthetic usage storage outage'); END
        `;
      }),
    );
    harness.emit(accountingObservation(2, 100, 1_002));
    await emitAccountingFence(harness, 1_003);
    await harness.run(
      Effect.flatMap(Effect.service(ServerSettingsService), (settings) =>
        settings.updateSettings({ usageStatsEnabled: true }),
      ),
    );
    for (let revision = 3; revision <= 130; revision += 1) {
      harness.emit(accountingObservation(revision, revision + 100, 1_001 + revision));
    }
    await emitAccountingFence(harness, 9_000);
    expect(await harness.run(readAccountingCursor)).toBe(9_000);
    expect(await harness.run(readAccountingInput)).toEqual([50]);

    await stopHarness();
    const restarted = await createHarness({ persistence });
    await restarted.run(recoverAccountingWrites);
    restarted.emit(accountingObservation(130, 230, 1_131));
    restarted.emit(accountingObservation(131, 300, 9_001));
    restarted.emit(accountingObservation(132, 307, 9_002));
    await emitAccountingFence(restarted, 10_500);
    expect(await restarted.run(readAccountingInput)).toEqual([57]);
    expect(await restarted.run(readAccountingCursor)).toBe(10_500);
    await stopHarness();
    const again = await createHarness({ persistence });
    again.emit(accountingObservation(133, 311, 10_501));
    again.emit(accountingObservation(1, 20, 10_502, "77536999-7c94-4d17-87ba-afa5cc6f169f"));
    await emitAccountingFence(again, 12_000);
    expect(await again.run(readAccountingInput)).toEqual([81]);
  });

  it("releases the checkpoint after bounded accounting retries even if the failed row is the tail", async () => {
    const harness = await createHarness();
    harness.emit(accountingObservation(1, 50, 1_000));
    await emitAccountingFence(harness, 1_001);
    await harness.run(failSecondAccountingRevision);
    harness.emit(accountingObservation(2, 100, 1_002));

    await vi.waitFor(async () => expect(await harness.run(readAccountingCursor)).toBe(1_002), {
      timeout: 4_000,
    });
    expect(await harness.run(readAccountingInput)).toEqual([50]);
  });

  it("advances the daemon cursor when the accounting ledger reaches its safe token limit", async () => {
    const harness = await createHarness();
    await harness.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
        UPDATE usage_accounting_capacity SET processed_tokens = ${Number.MAX_SAFE_INTEGER - 1}
        WHERE id = 1
      `;
      }),
    );
    harness.emit(accountingObservation(1, 1, 1_000));
    await emitAccountingFence(harness, 1_001);
    expect(await harness.run(readAccountingInput)).toEqual([1]);

    harness.emit(accountingObservation(1, 1, 2_000, "77536999-7c94-4d17-87ba-afa5cc6f169f"));
    await emitAccountingFence(harness, 2_001);
    expect(await harness.run(readAccountingInput)).toEqual([1]);
    expect(await harness.run(readAccountingCursor)).toBe(2_000);
  });

  it("rejects an implausible accounting observation without exhausting unrelated scopes", async () => {
    const harness = await createHarness();
    harness.emit(accountingObservation(1, Number.MAX_SAFE_INTEGER, 1_000));
    await emitAccountingFence(harness, 1_001);
    expect(await harness.run(readAccountingInput)).toEqual([]);
    expect(await harness.run(readAccountingCursor)).toBe(1_000);

    harness.emit(accountingObservation(1, 73, 2_000, "77536999-7c94-4d17-87ba-afa5cc6f169f"));
    await emitAccountingFence(harness, 2_001);
    expect(await harness.run(readAccountingInput)).toEqual([73]);
    expect(await harness.run(readAccountingCursor)).toBe(2_000);
  });

  it("separates usage accounting from turn-scoped generation samples and reroutes", async () => {
    const harness = await createHarness();
    const base = {
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-rate"),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    harness.emit({
      ...base,
      type: "thread.usage-accounting.updated",
      eventId: asEventId("evt-accounting"),
      payload: {
        scopeId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        models: [],
        completeness: "partial",
      },
    });
    const responseGeneration = { outputTokens: 50, durationMs: 2000 };
    harness.emit({
      ...base,
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-response"),
      payload: { usage: { usedTokens: 5000, responseGeneration } },
    });
    harness.emit({
      ...base,
      type: "model.rerouted",
      eventId: asEventId("evt-reroute"),
      payload: { fromModel: "before", toModel: "after", reason: "private details" },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "model.rerouted",
      ),
    );
    const activityById = (id: string) =>
      thread.activities.find((activity: ProviderRuntimeTestActivity) => activity.id === id);
    expect(activityById("evt-accounting")).toBeUndefined();
    expect(activityById("evt-response")).toMatchObject({
      kind: "context-window.updated",
      turnId: "turn-rate",
      payload: { responseGeneration },
    });
    expect(activityById("evt-reroute")).toMatchObject({
      kind: "model.rerouted",
      turnId: "turn-rate",
      payload: {},
    });
    expect(JSON.stringify(activityById("evt-reroute"))).not.toContain("private details");
  });

  it("projects context window updates into normalized thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        usage: {
          usedTokens: 1075,
          totalProcessedTokens: 10_200,
          maxTokens: 128_000,
          inputTokens: 1000,
          cachedInputTokens: 500,
          outputTokens: 50,
          reasoningOutputTokens: 25,
          lastUsedTokens: 1075,
          lastInputTokens: 1000,
          lastCachedInputTokens: 500,
          lastOutputTokens: 50,
          lastReasoningOutputTokens: 25,
          compactsAutomatically: true,
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );

    const usageActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
    );
    expect(usageActivity).toBeDefined();
    expect(usageActivity?.payload).toMatchObject({
      usedTokens: 1075,
      totalProcessedTokens: 10_200,
      maxTokens: 128_000,
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 50,
      reasoningOutputTokens: 25,
      lastUsedTokens: 1075,
      compactsAutomatically: true,
    });
  });

  it("projects Claude usage snapshots with context window into normalized thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-updated-claude-window"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        usage: {
          usedTokens: 31_251,
          lastUsedTokens: 31_251,
          maxTokens: 200_000,
          toolUses: 25,
          durationMs: 43_567,
        },
      },
      raw: {
        source: "claude.sdk.message",
        method: "claude/result/success",
        payload: {},
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );

    const usageActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
    );
    expect(usageActivity?.payload).toMatchObject({
      usedTokens: 31_251,
      lastUsedTokens: 31_251,
      maxTokens: 200_000,
      toolUses: 25,
      durationMs: 43_567,
    });
  });

  it("projects compacted thread state into context compaction activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-compacted"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-1"),
      payload: {
        state: "compacted",
        detail: { source: "provider" },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-compaction",
      ),
    );

    const activity = thread.activities.find(
      (candidate: ProviderRuntimeTestActivity) => candidate.kind === "context-compaction",
    );
    expect(activity?.summary).toBe("Context compacted");
    expect(activity?.tone).toBe("info");
  });

  it("projects Codex task lifecycle chunks into thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-task-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        taskType: "plan",
      },
    });

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-task-progress"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        description: "Comparing the desktop rollout chunks to the app-server stream.",
        summary: "Code reviewer is validating the desktop rollout chunks.",
      },
    });

    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-task-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        status: "completed",
        summary: "<proposed_plan>\n# Plan title\n</proposed_plan>",
      },
    });
    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-task-proposed-plan-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        planMarkdown: "# Plan title",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "task.completed",
        ) &&
        entry.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-1:turn:turn-task-1",
        ),
    );

    const started = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-started",
    );
    const progress = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-progress",
    );
    const completed = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-completed",
    );

    const progressPayload =
      progress?.payload && typeof progress.payload === "object"
        ? (progress.payload as Record<string, unknown>)
        : undefined;
    const completedPayload =
      completed?.payload && typeof completed.payload === "object"
        ? (completed.payload as Record<string, unknown>)
        : undefined;

    expect(started?.kind).toBe("task.started");
    expect(started?.summary).toBe("Plan task started");
    expect(progress?.kind).toBe("task.progress");
    expect(progressPayload?.detail).toBe("Code reviewer is validating the desktop rollout chunks.");
    expect(progressPayload?.summary).toBe(
      "Code reviewer is validating the desktop rollout chunks.",
    );
    expect(completed?.kind).toBe("task.completed");
    expect(completedPayload?.detail).toBe("<proposed_plan>\n# Plan title\n</proposed_plan>");
    expect(
      thread.proposedPlans.find(
        (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-task-1",
      )?.planMarkdown,
    ).toBe("# Plan title");
  });

  it("records tasks closed at Claude resume as session work-log entries", async () => {
    const harness = await createHarness();
    const eventId = asEventId("evt-resume-task-closed");
    harness.emit({
      type: "task.completed",
      eventId,
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        taskId: "old-workflow",
        taskType: "local_workflow",
        reason: "unfinished_at_resume",
        status: "failed",
        summary: "The workflow had no recorded end.",
      },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity: ProviderRuntimeTestActivity) => activity.id === eventId),
    );
    const activity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === eventId,
    );
    expect(activity).toMatchObject({
      kind: "task.completed",
      tone: "info",
      summary: "Task closed during session resume",
      turnId: null,
      payload: {
        taskId: "old-workflow",
        taskType: "local_workflow",
        reason: "unfinished_at_resume",
        status: "failed",
        detail: "The workflow had no recorded end.",
      },
    });
    expect(activity?.payload).not.toHaveProperty("observed");
  });

  it("projects provider hook lifecycle into bounded work-log activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "hook.started",
      eventId: asEventId("evt-hook-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hook-1"),
      payload: {
        hookId: "hook-1",
        hookName: "command hook",
        hookEvent: "postToolUse",
      },
    });

    harness.emit({
      type: "hook.completed",
      eventId: asEventId("evt-hook-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hook-1"),
      payload: {
        hookId: "hook-1",
        outcome: "error",
        output: "Hook rejected the output because validation failed.",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-completed",
      ),
    );
    const started = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-started",
    );
    const completed = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-completed",
    );
    const completedPayload =
      completed?.payload && typeof completed.payload === "object"
        ? (completed.payload as Record<string, unknown>)
        : undefined;

    expect(started?.kind).toBe("hook.started");
    expect(started?.summary).toBe("command hook started");
    expect(started?.turnId).toBe("turn-hook-1");
    expect(completed?.kind).toBe("hook.completed");
    expect(completed?.tone).toBe("error");
    expect(completed?.summary).toBe("Hook failed");
    expect(completedPayload?.detail).toBe("Hook rejected the output because validation failed.");
  });

  it("projects structured user input request and resolution as thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("evt-user-input-requested"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.make("req-user-input-1"),
      payload: {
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
    });

    harness.emit({
      type: "user-input.resolved",
      eventId: asEventId("evt-user-input-resolved"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.make("req-user-input-1"),
      payload: {
        answers: {
          sandbox_mode: "workspace-write",
        },
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.requested",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.resolved",
        ),
    );

    const requested = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-requested",
    );
    expect(requested?.kind).toBe("user-input.requested");

    const resolved = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolved?.kind).toBe("user-input.resolved");
    expect(resolvedPayload?.answers).toEqual({
      sandbox_mode: "workspace-write",
    });
  });

  it("continues processing runtime events after a single event handler failure", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-invalid-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-invalid"),
      itemId: asItemId("item-invalid"),
      payload: {
        streamKind: "assistant_text",
        delta: undefined,
      },
    } as unknown as ProviderRuntimeEvent);

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error-after-failure"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-after-failure"),
      payload: {
        message: "runtime still processed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "runtime still processed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime still processed");
  });
});
