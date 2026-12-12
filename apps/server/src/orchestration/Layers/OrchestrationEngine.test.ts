import {
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
  EventId,
  ManualFollowUpId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  ProviderInstanceId,
  ProviderDriverKind,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";

import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ServerConfig } from "../../config.ts";
import { buildTerminalSessionReconciliationCommand } from "../terminalSessionReconciliation.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);

async function createOrchestrationSystem() {
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-engine-test-",
  });
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolverLive),
    Layer.provide(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(orchestrationLayer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  return {
    engine,
    snapshotQuery,
    readModel: () => runtime.runPromise(snapshotQuery.getSnapshot()),
    run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
    dispose: () => runtime.dispose(),
  };
}

function now() {
  return "2026-01-01T00:00:00.000Z";
}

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

describe("OrchestrationEngine", () => {
  it("repairs a stale terminal turn once while preserving pending operator work", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const threadId = ThreadId.make("recover-thread");
    const projectId = asProjectId("recover-project");
    const turnId = asTurnId("recover-turn");
    const createdAt = now();
    const completedAt = "2026-01-01T00:00:02.000Z";
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "gpt-5-codex" };
    const thread = async () =>
      (await system.readModel()).threads.find((row) => row.id === threadId);
    const dispatch = (command: OrchestrationCommand) => system.run(engine.dispatch(command));
    const options = {
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      modelSelection,
    } as const;
    try {
      await dispatch({
        type: "project.create",
        commandId: CommandId.make("recover-project-create"),
        projectId,
        title: "Recovery fixture",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt,
      });
      await dispatch({
        type: "thread.create",
        commandId: CommandId.make("recover-thread-create"),
        projectId,
        threadId,
        title: "Recovery fixture",
        branch: null,
        worktreePath: null,
        createdAt,
        ...options,
      });
      const running = {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: instanceId,
        runtimeMode: "approval-required",
        activeTurnId: turnId,
        lastError: null,
        updatedAt: createdAt,
      } as const;
      await dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("recover-session"),
        threadId,
        session: running,
        createdAt,
      });
      await dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("recover-delta"),
        threadId,
        turnId,
        messageId: asMessageId("recover-streaming-message"),
        delta: "Keep present text exactly",
        createdAt,
      });
      const activity = (
        kind:
          | "approval.requested"
          | "approval.resolved"
          | "user-input.requested"
          | "user-input.resolved",
        time = createdAt,
      ) =>
        dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`recover-${kind}`),
          threadId,
          createdAt: time,
          activity: {
            id: EventId.make(`recover-${kind}`),
            tone: "approval",
            kind,
            summary: "Operator request",
            payload: { requestId: `recovery-${kind.split(".")[0]}` },
            turnId,
            createdAt: time,
          },
        });
      await activity("approval.requested");
      const followUpId = ManualFollowUpId.make("recover-queued");
      const messageId = asMessageId("recover-queued-message");
      const reservationCommandId = CommandId.make("recover-reserve");
      const followUpDispatch = { titleSeed: "Recovery fixture", ...options };
      await dispatch({
        type: "thread.manual-follow-up.reserve",
        commandId: reservationCommandId,
        threadId,
        followUpId,
        messageId,
        dispatch: followUpDispatch,
        createdAt,
      });
      await dispatch({
        type: "thread.manual-follow-up.enqueue",
        commandId: CommandId.make("recover-enqueue"),
        threadId,
        followUpId,
        reservationCommandId,
        message: { messageId, role: "user", text: "Keep this follow-up queued", attachments: [] },
        dispatch: followUpDispatch,
        createdAt,
      });

      const stale = await thread();
      expect(stale?.session?.status).toBe("running");
      expect(stale?.latestTurn).toMatchObject({ turnId, state: "running", completedAt: null });
      expect(stale?.messages[0]?.streaming).toBe(true);
      const evidence = {
        type: "turn.completed",
        eventId: EventId.make("recover-runtime-event"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        threadId,
        turnId,
        createdAt: completedAt,
        payload: { state: "completed" },
      } as const;
      if (!stale) throw new Error("Expected the running fixture");
      expect(
        buildTerminalSessionReconciliationCommand(stale, {
          ...evidence,
          providerRefs: { childProviderThreadId: "child-thread" },
        }),
      ).toBeNull();
      expect(
        buildTerminalSessionReconciliationCommand(stale, {
          ...evidence,
          providerInstanceId: ProviderInstanceId.make("unrelated-instance"),
        }),
      ).toBeNull();
      expect(
        buildTerminalSessionReconciliationCommand(stale, {
          ...evidence,
          createdAt: "2025-12-31T23:59:59.000Z",
        }),
      ).toBeNull();
      for (const [state, outcome] of [
        ["failed", "error"],
        ["interrupted", "interrupted"],
        ["cancelled", "interrupted"],
      ] as const) {
        expect(
          buildTerminalSessionReconciliationCommand(stale, {
            ...evidence,
            payload: { state },
          })?.state,
        ).toBe(outcome);
      }
      const repair = buildTerminalSessionReconciliationCommand(stale, evidence);
      if (!repair) throw new Error("Expected the exact completion to produce a repair");
      await expect(dispatch(repair)).rejects.toMatchObject({
        _tag: "OrchestrationCommandInvariantError",
      });
      expect((await thread())?.session?.status).toBe("running");

      await activity("approval.resolved");
      await activity("user-input.requested");
      await expect(dispatch(repair)).rejects.toMatchObject({
        _tag: "OrchestrationCommandInvariantError",
      });
      expect((await thread())?.session?.status).toBe("running");
      await activity("user-input.resolved", "2026-01-01T00:00:01.000Z");
      const beforeRepair = await system.readModel();
      await Promise.all([dispatch(repair), dispatch(repair)]);
      const events = Array.from(
        await system.run(Stream.runCollect(engine.readEvents(beforeRepair.snapshotSequence))),
      );
      expect(events.map((event) => event.type)).toEqual(["thread.session-terminal-reconciled"]);
      const repaired = await thread();
      expect(repaired?.session).toMatchObject({
        ...running,
        status: "ready",
        activeTurnId: null,
        updatedAt: completedAt,
      });
      const recoveredTurn = {
        turnId,
        state: "completed",
        completedAt,
        recovered: true,
      };
      expect(repaired?.latestTurn).toMatchObject(recoveredTurn);

      const { snapshotQuery } = system;
      const { command, shell, threadShell, detail } = await system.run(
        Effect.all({
          command: snapshotQuery.getCommandReadModel(),
          shell: snapshotQuery.getShellSnapshot(),
          threadShell: snapshotQuery.getThreadShellById(threadId),
          detail: snapshotQuery.getThreadDetailSnapshotById(threadId),
        }),
      );
      expect(command.threads.find((row) => row.id === threadId)?.latestTurn).toMatchObject(
        recoveredTurn,
      );
      expect(shell.threads.find((row) => row.id === threadId)?.latestTurn).toMatchObject(
        recoveredTurn,
      );
      expect(Option.getOrUndefined(threadShell)?.latestTurn).toMatchObject(recoveredTurn);
      expect(Option.getOrUndefined(detail)?.thread.latestTurn).toMatchObject(recoveredTurn);
      expect(repaired?.messages).toEqual([
        expect.objectContaining({ text: "Keep present text exactly", streaming: false }),
      ]);
      expect(repaired?.checkpoints).toEqual([]);
      expect(repaired?.manualFollowUps).toEqual(stale.manualFollowUps);
      await expect(
        dispatch({
          type: "thread.manual-follow-up.activate",
          commandId: CommandId.make("recover-auto-follow-up"),
          threadId,
          followUpId,
          activationMode: "automatic-after-settlement",
          createdAt: completedAt,
        }),
      ).rejects.toMatchObject({ detail: expect.stringContaining("remains pending") });

      await dispatch({
        type: "thread.manual-follow-up.cancel",
        commandId: CommandId.make("recover-cancel-queued"),
        threadId,
        followUpId,
        createdAt: completedAt,
      });
      await dispatch({
        type: "thread.auto-nudge.configure",
        commandId: CommandId.make("recover-configure-auto-nudge"),
        threadId,
        expectedAuthorityRevision: 0,
        maxRounds: 2,
        mode: "steady-progress",
        prompt: "Continue the task",
        backgroundContinuation: true,
        createdAt: completedAt,
      });
      const autoNudge = (await thread())?.autoNudge;
      if (!autoNudge) throw new Error("Expected Auto Nudge configuration");
      await expect(
        dispatch({
          type: "thread.auto-nudge.dispatch",
          commandId: CommandId.make("recover-do-not-nudge"),
          threadId,
          expectedAuthorityRevision: autoNudge.authorityRevision,
          completedTurnId: turnId,
          dispatchSource: "background",
          messageId: asMessageId("recover-nudge-message"),
          createdAt: completedAt,
        }),
      ).rejects.toMatchObject({ detail: expect.stringContaining("completed turn") });

      const successorId = asTurnId("recover-successor");
      await dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("recover-new-session"),
        threadId,
        session: { ...running, activeTurnId: successorId, updatedAt: completedAt },
        createdAt: completedAt,
      });
      await expect(
        dispatch({ ...repair, commandId: CommandId.make("recover-old-proof-new-id") }),
      ).rejects.toMatchObject({ _tag: "OrchestrationCommandInvariantError" });
      expect((await thread())?.latestTurn).toMatchObject({
        turnId: successorId,
        state: "running",
      });
    } finally {
      await system.dispose();
    }
  });

  it("bootstraps command handling from persisted projections without reading the full snapshot", async () => {
    let nextSequence = 8;
    const eventStore: OrchestrationEventStoreShape = {
      append: (event) =>
        Effect.sync(() => {
          const savedEvent = {
            ...event,
            sequence: nextSequence,
          } as OrchestrationEvent;
          nextSequence += 1;
          return savedEvent;
        }),
      readFromSequence: () => Stream.empty,
      readAll: () =>
        Stream.fail(
          new PersistenceSqlError({
            operation: "test.readAll",
            detail: "historical replay should not be used during bootstrap",
          }),
        ),
    };

    const projectionSnapshot = {
      snapshotSequence: 7,
      updatedAt: "2026-03-03T00:00:04.000Z",
      projects: [
        {
          id: asProjectId("project-bootstrap"),
          title: "Bootstrap Project",
          workspaceRoot: "/tmp/project-bootstrap",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [],
          createdAt: "2026-03-03T00:00:00.000Z",
          updatedAt: "2026-03-03T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      threads: [
        {
          id: ThreadId.make("thread-bootstrap"),
          projectId: asProjectId("project-bootstrap"),
          title: "Bootstrap Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access" as const,
          branch: null,
          worktreePath: null,
          autoNudge: DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
          manualFollowUps: [],
          latestTurn: null,
          createdAt: "2026-03-03T00:00:02.000Z",
          updatedAt: "2026-03-03T00:00:03.000Z",
          archivedAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [],
          checkpoints: [],
          session: null,
        },
      ],
    };
    const commandReadModel = {
      ...projectionSnapshot,
      threads: projectionSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
      })),
    };
    let fullSnapshotReadCount = 0;

    const layer = OrchestrationEngineLive.pipe(
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          getCommandReadModel: () => Effect.succeed(commandReadModel),
          getSnapshot: () =>
            Effect.sync(() => {
              fullSnapshotReadCount += 1;
              return projectionSnapshot;
            }),
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getArchivedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getDeletedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: projectionSnapshot.snapshotSequence }),
          getCounts: () => Effect.succeed({ projectCount: 1, threadCount: 1 }),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getProjectWorkspaceRootById: () => Effect.succeed(Option.none()),
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getThreadShellById: () => Effect.succeed(Option.none()),
          getPostTerminalStaleSteerCandidateThreadIds: () => Effect.succeed([]),
          getThreadAgentConversations: () => Effect.die("unused"),
          getThreadTurnActivityPage: () => Effect.die("unused"),
          getThreadTurnWorkLogPresence: () => Effect.die("unused"),
          getThreadDetailById: () => Effect.succeed(Option.none()),
          getThreadDetailSnapshotById: () => Effect.succeed(Option.none()),
        }),
      ),
      Layer.provide(
        Layer.succeed(OrchestrationProjectionPipeline, {
          bootstrap: Effect.void,
          projectEvent: () => Effect.void,
        } satisfies OrchestrationProjectionPipelineShape),
      ),
      Layer.provide(Layer.succeed(OrchestrationEventStore, eventStore)),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
    );

    const runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-bootstrap-thread-update"),
        threadId: ThreadId.make("thread-bootstrap"),
        title: "Updated Bootstrap Thread",
      }),
    );

    expect(result.sequence).toBe(8);
    expect(fullSnapshotReadCount).toBe(0);

    await runtime.dispose();
  });

  it("persists deterministic read models for repeated snapshot reads", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-1-create"),
        projectId: asProjectId("project-1"),
        title: "Project 1",
        workspaceRoot: "/tmp/project-1",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-1-create"),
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
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("msg-1"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    const readModelA = await system.readModel();
    const readModelB = await system.readModel();
    expect(readModelB).toEqual(readModelA);
    await system.dispose();
  });

  it("rejects a second turn start while the first start is still materializing", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-single-flight-create"),
        projectId: asProjectId("project-single-flight"),
        title: "Project Single Flight",
        workspaceRoot: "/tmp/project-single-flight",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-single-flight-create"),
        threadId: ThreadId.make("thread-single-flight"),
        projectId: asProjectId("project-single-flight"),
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
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-single-flight-1"),
        threadId: ThreadId.make("thread-single-flight"),
        message: {
          messageId: asMessageId("msg-single-flight-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    const snapshotAfterFirstStart = await system.readModel();
    const threadAfterFirstStart = snapshotAfterFirstStart.threads.find(
      (thread) => thread.id === "thread-single-flight",
    );
    expect(threadAfterFirstStart?.session?.status).toBe("starting");

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-single-flight-2"),
          threadId: ThreadId.make("thread-single-flight"),
          message: {
            messageId: asMessageId("msg-single-flight-2"),
            role: "user",
            text: "second",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      ),
    ).rejects.toThrow("already has a turn starting or running");

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.filter((event) => event.type === "thread.turn-start-requested")).toHaveLength(1);
    expect(events.filter((event) => event.type === "thread.message-sent")).toHaveLength(1);

    await system.dispose();
  });

  it("retains a Claude send's modes until the exact active turn can be checked", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const threadId = ThreadId.make("thread-start-routes-to-steer");
    const activeTurnId = TurnId.make("turn-active");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-start-routes-to-steer-create"),
        projectId: asProjectId("project-start-routes-to-steer"),
        title: "Project Start Routes To Steer",
        workspaceRoot: "/tmp/project-start-routes-to-steer",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-8",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-start-routes-to-steer-create"),
        threadId,
        projectId: asProjectId("project-start-routes-to-steer"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-8",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-start-routes-to-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-routes-to-steer"),
        threadId,
        message: {
          messageId: asMessageId("msg-start-routes-to-steer"),
          role: "user",
          text: "queued while Claude is active",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.filter((event) => event.type === "thread.turn-steer-requested")).toHaveLength(0);
    const routedMessage = events.find(
      (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "msg-start-routes-to-steer",
    );
    expect(routedMessage?.payload.turnId).toBeNull();
    expect(
      events.filter(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }> =>
          event.type === "thread.turn-start-requested" &&
          event.payload.messageId === "msg-start-routes-to-steer",
      ),
    ).toMatchObject([
      {
        payload: {
          priorActiveTurnId: activeTurnId,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
        },
      },
    ]);

    await system.dispose();
  });

  it("starts a new turn when only a stale latest running turn remains", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const threadId = ThreadId.make("thread-stale-latest-running-starts-new-turn");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stale-latest-create"),
        projectId: asProjectId("project-stale-latest"),
        title: "Project Stale Latest",
        workspaceRoot: "/tmp/project-stale-latest",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.5",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-stale-latest-create"),
        threadId,
        projectId: asProjectId("project-stale-latest"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.5",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-stale-latest-first"),
        threadId,
        message: {
          messageId: asMessageId("msg-stale-latest-first"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-stale-latest-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-stale-latest-second"),
        threadId,
        message: {
          messageId: asMessageId("msg-stale-latest-second"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(
      events.filter(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }> =>
          event.type === "thread.turn-start-requested",
      ),
    ).toHaveLength(2);
    expect(
      events.filter(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-steer-requested" }> =>
          event.type === "thread.turn-steer-requested",
      ),
    ).toHaveLength(0);
    const secondMessage = events.find(
      (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "msg-stale-latest-second",
    );
    expect(secondMessage?.payload.turnId).toBeNull();

    await system.dispose();
  });

  it("archives and unarchives threads through orchestration commands", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-archive-create"),
        projectId: asProjectId("project-archive"),
        title: "Project Archive",
        workspaceRoot: "/tmp/project-archive",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-archive-create"),
        threadId: ThreadId.make("thread-archive"),
        projectId: asProjectId("project-archive"),
        title: "Archive me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-thread-archive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).not.toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("cmd-thread-unarchive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).toBeNull();

    await system.dispose();
  });

  it("replays append-only events from sequence", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-replay-create"),
        projectId: asProjectId("project-replay"),
        title: "Replay Project",
        workspaceRoot: "/tmp/project-replay",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-replay-create"),
        threadId: ThreadId.make("thread-replay"),
        projectId: asProjectId("project-replay"),
        title: "replay",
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
    await system.run(
      engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-thread-replay-delete"),
        threadId: ThreadId.make("thread-replay"),
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.auto-nudge-stopped",
      "thread.deleted",
    ]);
    await system.dispose();
  });

  it("streams persisted domain events in order", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stream-create"),
        projectId: asProjectId("project-stream"),
        title: "Stream Project",
        workspaceRoot: "/tmp/project-stream",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const eventTypes = await system.run(
      Effect.gen(function* () {
        const pull = yield* Stream.toPull(engine.streamDomainEvents);
        const firstPull = yield* Effect.forkChild(pull);
        // The pull fiber acquires the hot PubSub subscription during this deterministic
        // scheduler handoff, before either command can publish its event.
        yield* Effect.yieldNow;
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-stream-thread-create"),
          threadId: ThreadId.make("thread-stream"),
          projectId: asProjectId("project-stream"),
          title: "domain-stream",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-stream-thread-update"),
          threadId: ThreadId.make("thread-stream"),
          title: "domain-stream-updated",
        });
        const eventTypes = Array.from(yield* Fiber.join(firstPull), (event) => event.type);
        while (eventTypes.length < 2) {
          eventTypes.push(...Array.from(yield* pull, (event) => event.type));
        }
        return eventTypes;
      }).pipe(Effect.scoped),
    );

    expect(Array.from(eventTypes)).toEqual(["thread.created", "thread.meta-updated"]);
    await system.dispose();
  });

  it("records command ack duration using the first committed event type", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-ack-create"),
        projectId: asProjectId("project-ack"),
        title: "Ack Project",
        workspaceRoot: "/tmp/project-ack",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-ack-create"),
        threadId: ThreadId.make("thread-ack"),
        projectId: asProjectId("project-ack"),
        title: "Ack Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_command_ack_duration", {
        commandType: "thread.create",
        aggregateKind: "thread",
        ackEventType: "thread.created",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("records failed command dispatches as metric failures", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-missing-project"),
          threadId: ThreadId.make("thread-missing-project"),
          projectId: asProjectId("project-missing"),
          title: "Missing Project Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("does not exist");

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_commands_total", {
        commandType: "thread.create",
        aggregateKind: "thread",
        outcome: "failure",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("stores completed checkpoint summaries even when no files changed", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-turn-diff-create"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn Diff Project",
        workspaceRoot: "/tmp/project-turn-diff",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-turn-diff-create"),
        threadId: ThreadId.make("thread-turn-diff"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn diff thread",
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
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-turn-diff-complete"),
        threadId: ThreadId.make("thread-turn-diff"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );

    const thread = (await system.readModel()).threads.find(
      (entry) => entry.id === "thread-turn-diff",
    );
    expect(thread?.checkpoints).toEqual([
      {
        turnId: asTurnId("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: createdAt,
      },
    ]);
    await system.dispose();
  });

  it("keeps processing queued commands after a storage failure", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;
    let shouldFailFirstAppend = true;

    const flakyStore: OrchestrationEventStoreShape = {
      append(event) {
        if (shouldFailFirstAppend && event.commandId === CommandId.make("cmd-flaky-1")) {
          shouldFailFirstAppend = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.append",
              detail: "append failed",
            }),
          );
        }
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-orchestration-engine-test-",
    });

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(Layer.succeed(OrchestrationEventStore, flakyStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-flaky-create"),
        projectId: asProjectId("project-flaky"),
        title: "Flaky Project",
        workspaceRoot: "/tmp/project-flaky",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-flaky-1"),
          threadId: ThreadId.make("thread-flaky-fail"),
          projectId: asProjectId("project-flaky"),
          title: "flaky-fail",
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
      ),
    ).rejects.toThrow("append failed");

    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-flaky-2"),
        threadId: ThreadId.make("thread-flaky-ok"),
        projectId: asProjectId("project-flaky"),
        title: "flaky-ok",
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

    expect(result.sequence).toBe(2);
    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);
    await runtime.dispose();
  });

  it("rolls back all events for a multi-event command when projection fails mid-dispatch", async () => {
    let shouldFailRequestedProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailRequestedProjection &&
          event.commandId === CommandId.make("cmd-turn-start-atomic") &&
          event.type === "thread.turn-start-requested"
        ) {
          shouldFailRequestedProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-atomic-create"),
        projectId: asProjectId("project-atomic"),
        title: "Atomic Project",
        workspaceRoot: "/tmp/project-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-atomic-create"),
        threadId: ThreadId.make("thread-atomic"),
        projectId: asProjectId("project-atomic"),
        title: "atomic",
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

    const turnStartCommand = {
      type: "thread.turn.start" as const,
      commandId: CommandId.make("cmd-turn-start-atomic"),
      threadId: ThreadId.make("thread-atomic"),
      message: {
        messageId: asMessageId("msg-atomic-1"),
        role: "user" as const,
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required" as const,
      createdAt,
    };

    await expect(runtime.runPromise(engine.dispatch(turnStartCommand))).rejects.toThrow(
      "projection failed",
    );

    const eventsAfterFailure = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterFailure.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);

    const retryResult = await runtime.runPromise(engine.dispatch(turnStartCommand));
    expect(retryResult.sequence).toBe(4);

    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);
    expect(
      eventsAfterRetry.filter((event) => event.commandId === turnStartCommand.commandId),
    ).toHaveLength(2);

    await runtime.dispose();
  });

  it("reconciles command state when append persists but projection fails", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;

    const nonTransactionalStore: OrchestrationEventStoreShape = {
      append(event) {
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    let shouldFailProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailProjection &&
          event.commandId === CommandId.make("cmd-thread-archive-sync-fail")
        ) {
          shouldFailProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(Layer.succeed(OrchestrationEventStore, nonTransactionalStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-sync-create"),
        projectId: asProjectId("project-sync"),
        title: "Sync Project",
        workspaceRoot: "/tmp/project-sync",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-sync-create"),
        threadId: ThreadId.make("thread-sync"),
        projectId: asProjectId("project-sync"),
        title: "sync-before",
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

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-fail"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("projection failed");

    const retry = await runtime.runPromise(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-thread-archive-sync-retry"),
        threadId: ThreadId.make("thread-sync"),
      }),
    );
    expect(retry.sequence).toBe(5);
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.auto-nudge-stopped",
      "thread.auto-nudge-stopped",
      "thread.archived",
    ]);

    await runtime.dispose();
  });

  it("durably deduplicates manual enqueue and admits exactly one concurrent FIFO activation", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = "2026-07-28T00:00:00.000Z";
    const projectId = asProjectId("project-manual-follow-up-atomic");
    const threadId = ThreadId.make("thread-manual-follow-up-atomic");
    const followUpId = ManualFollowUpId.make("manual-follow-up-atomic");
    const messageId = asMessageId("message-manual-follow-up-atomic");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-manual-follow-up-atomic"),
        projectId,
        title: "Manual Follow-up Atomic Project",
        workspaceRoot: "/tmp/project-manual-follow-up-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-manual-follow-up-atomic"),
        threadId,
        projectId,
        title: "Manual follow-up atomic thread",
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

    const reservationCommandId = CommandId.make("cmd-manual-follow-up-reserve-atomic");
    const dispatch = {
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      titleSeed: "Manual follow-up atomic thread",
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    } as const;
    const reserve = {
      type: "thread.manual-follow-up.reserve",
      commandId: reservationCommandId,
      threadId,
      followUpId,
      messageId,
      dispatch,
      createdAt,
    } as const satisfies Extract<OrchestrationCommand, { type: "thread.manual-follow-up.reserve" }>;
    const enqueue = {
      type: "thread.manual-follow-up.enqueue",
      commandId: CommandId.make("cmd-manual-follow-up-enqueue-atomic"),
      threadId,
      followUpId,
      reservationCommandId,
      message: {
        messageId,
        role: "user",
        text: "manual operator work wins",
        attachments: [],
      },
      dispatch,
      createdAt,
    } as const satisfies Extract<OrchestrationCommand, { type: "thread.manual-follow-up.enqueue" }>;
    await system.run(engine.dispatch(reserve));
    const eventsBeforeReservationRetry = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    await system.run(engine.dispatch(reserve));
    const eventsAfterReservationRetry = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    expect(eventsAfterReservationRetry).toHaveLength(eventsBeforeReservationRetry.length);
    await system.run(engine.dispatch(enqueue));
    const eventsBeforeRetry = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    await system.run(engine.dispatch(enqueue));
    const eventsAfterRetry = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    expect(eventsAfterRetry).toHaveLength(eventsBeforeRetry.length);
    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("server:manual-follow-up-provider-ready-atomic"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    const activationCandidates = [
      {
        type: "thread.manual-follow-up.activate",
        commandId: CommandId.make("cmd-manual-follow-up-activate-a"),
        threadId,
        followUpId,
        activationMode: "automatic-after-settlement",
        createdAt,
      },
      {
        type: "thread.manual-follow-up.activate",
        commandId: CommandId.make("cmd-manual-follow-up-activate-b"),
        threadId,
        followUpId,
        activationMode: "automatic-after-settlement",
        createdAt,
      },
    ] as const satisfies ReadonlyArray<
      Extract<OrchestrationCommand, { type: "thread.manual-follow-up.activate" }>
    >;
    const results = await Promise.allSettled(
      activationCandidates.map((command) => system.run(engine.dispatch(command))),
    );
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({
      _tag: "OrchestrationCommandInvariantError",
      commandType: "thread.manual-follow-up.activate",
      detail: expect.stringMatching(/already has an unresolved provider handoff/i),
    });
    const winnerIndex = results.findIndex((result) => result.status === "fulfilled");
    const winner = activationCandidates[winnerIndex];
    if (winner === undefined) {
      throw new Error("Expected one manual follow-up activation winner.");
    }

    const readModel = await system.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.manualFollowUps).toEqual([
      expect.objectContaining({
        id: followUpId,
        status: "handoff",
        activationCommandId: winner.commandId,
      }),
    ]);
    expect(thread?.messages.filter((message) => message.id === messageId)).toHaveLength(1);

    const activationEvents = (
      await system.run(
        Stream.runCollect(engine.readEvents(0)).pipe(
          Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
        ),
      )
    ).filter((event) => event.commandId === winner.commandId);
    expect(activationEvents.map((event) => event.type)).toEqual([
      "thread.manual-follow-up-activated",
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);

    await system.run(
      engine.dispatch({
        type: "thread.manual-follow-up.accept",
        commandId: CommandId.make("server:manual-follow-up-accept-atomic"),
        threadId,
        followUpId,
        activationCommandId: winner.commandId,
        acceptedAt: createdAt,
      }),
    );
    const afterAccept = await system.readModel();
    expect(afterAccept.threads.find((entry) => entry.id === threadId)?.manualFollowUps).toEqual([]);

    await system.dispose();
  });

  it("serializes manual reservation and Auto Nudge in server arrival order", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = new Date().toISOString();
    const projectId = asProjectId("project-manual-auto-nudge-order");
    const threadId = ThreadId.make("thread-manual-auto-nudge-order");
    const completedTurnId = asTurnId("turn-manual-auto-nudge-order");
    const dispatch = {
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      titleSeed: "Manual and Auto Nudge order",
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    } as const;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-manual-auto-nudge-order"),
        projectId,
        title: "Manual and Auto Nudge order",
        workspaceRoot: "/tmp/project-manual-auto-nudge-order",
        defaultModelSelection: dispatch.modelSelection,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-manual-auto-nudge-order"),
        threadId,
        projectId,
        title: "Manual and Auto Nudge order",
        modelSelection: dispatch.modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.auto-nudge.configure",
        commandId: CommandId.make("cmd-configure-manual-auto-nudge-order"),
        threadId,
        expectedAuthorityRevision: 0,
        mode: "steady-progress",
        prompt: "Automatic continuation must lose to an earlier reservation.",
        backgroundContinuation: false,
        maxRounds: 5,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-terminal-manual-auto-nudge-order"),
        threadId,
        turnId: completedTurnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-manual-auto-nudge-order/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );

    const firstFollowUpId = ManualFollowUpId.make("manual-follow-up-before-auto-nudge");
    const firstReservationCommandId = CommandId.make("cmd-reserve-before-auto-nudge");
    await system.run(
      engine.dispatch({
        type: "thread.manual-follow-up.reserve",
        commandId: firstReservationCommandId,
        threadId,
        followUpId: firstFollowUpId,
        messageId: asMessageId("message-before-auto-nudge"),
        dispatch,
        createdAt,
      }),
    );
    await expect(
      system.run(
        engine.dispatch({
          type: "thread.auto-nudge.dispatch",
          commandId: CommandId.make("cmd-auto-nudge-after-reservation"),
          threadId,
          expectedAuthorityRevision: 1,
          completedTurnId,
          dispatchSource: "foreground",
          messageId: asMessageId("message-auto-nudge-after-reservation"),
          createdAt,
        }),
      ),
    ).rejects.toMatchObject({
      _tag: "OrchestrationCommandInvariantError",
      detail: expect.stringMatching(/manual.*priority/i),
    });

    await system.run(
      engine.dispatch({
        type: "thread.manual-follow-up.cancel",
        commandId: CommandId.make("cmd-cancel-before-auto-nudge"),
        threadId,
        followUpId: firstFollowUpId,
        createdAt,
      }),
    );
    const autoNudgeMessageId = asMessageId("message-auto-nudge-wins-order");
    await system.run(
      engine.dispatch({
        type: "thread.auto-nudge.dispatch",
        commandId: CommandId.make("cmd-auto-nudge-wins-order"),
        threadId,
        expectedAuthorityRevision: 1,
        completedTurnId,
        dispatchSource: "foreground",
        messageId: autoNudgeMessageId,
        createdAt,
      }),
    );

    const laterFollowUpId = ManualFollowUpId.make("manual-follow-up-after-auto-nudge");
    await system.run(
      engine.dispatch({
        type: "thread.manual-follow-up.reserve",
        commandId: CommandId.make("cmd-reserve-after-auto-nudge"),
        threadId,
        followUpId: laterFollowUpId,
        messageId: asMessageId("message-after-auto-nudge"),
        dispatch,
        createdAt,
      }),
    );

    const readModel = await system.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.messages.some((message) => message.id === autoNudgeMessageId)).toBe(true);
    expect(thread?.manualFollowUps).toEqual([
      expect.objectContaining({
        id: laterFollowUpId,
        status: "reserving",
      }),
    ]);

    await system.dispose();
  });

  it("atomically admits one concurrent Auto Nudge dispatch and deduplicates its retry", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = new Date().toISOString();
    const projectId = asProjectId("project-auto-nudge-atomic");
    const threadId = ThreadId.make("thread-auto-nudge-atomic");
    const completedTurnId = asTurnId("turn-auto-nudge-atomic");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-auto-nudge-atomic"),
        projectId,
        title: "Auto Nudge Atomic Project",
        workspaceRoot: "/tmp/project-auto-nudge-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-auto-nudge-atomic"),
        threadId,
        projectId,
        title: "Auto Nudge atomic thread",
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
    await system.run(
      engine.dispatch({
        type: "thread.auto-nudge.configure",
        commandId: CommandId.make("cmd-auto-nudge-atomic-configure"),
        threadId,
        expectedAuthorityRevision: 0,
        mode: "steady-progress",
        prompt: "Persisted exact-thread atomic prompt",
        backgroundContinuation: false,
        maxRounds: 5,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-auto-nudge-atomic-terminal"),
        threadId,
        turnId: completedTurnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-auto-nudge-atomic/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );

    const candidates = [
      {
        type: "thread.auto-nudge.dispatch",
        commandId: CommandId.make("cmd-auto-nudge-atomic-dispatch-a"),
        threadId,
        expectedAuthorityRevision: 1,
        completedTurnId,
        dispatchSource: "foreground",
        messageId: asMessageId("msg-auto-nudge-atomic-a"),
        createdAt,
      },
      {
        type: "thread.auto-nudge.dispatch",
        commandId: CommandId.make("cmd-auto-nudge-atomic-dispatch-b"),
        threadId,
        expectedAuthorityRevision: 1,
        completedTurnId,
        dispatchSource: "foreground",
        messageId: asMessageId("msg-auto-nudge-atomic-b"),
        createdAt,
      },
    ] as const satisfies ReadonlyArray<
      Extract<OrchestrationCommand, { type: "thread.auto-nudge.dispatch" }>
    >;

    const results = await Promise.allSettled(
      candidates.map((command) => system.run(engine.dispatch(command))),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const winnerIndex = results.findIndex((result) => result.status === "fulfilled");
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    const winner = candidates[winnerIndex];
    if (winner === undefined) {
      throw new Error("Expected one Auto Nudge dispatch winner.");
    }

    const eventsAfterRace = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    const raceEvents = eventsAfterRace.filter(
      (event) =>
        event.commandId === candidates[0].commandId || event.commandId === candidates[1].commandId,
    );
    expect(raceEvents.map((event) => event.type)).toEqual([
      "thread.auto-nudge-dispatched",
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);
    expect(raceEvents.every((event) => event.commandId === winner.commandId)).toBe(true);
    const messageEvent = raceEvents.find((event) => event.type === "thread.message-sent");
    expect(messageEvent?.type === "thread.message-sent" ? messageEvent.payload.text : null).toBe(
      "Persisted exact-thread atomic prompt",
    );

    const beforeRetryCount = eventsAfterRace.length;
    await system.run(engine.dispatch(winner));
    const eventsAfterRetry = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry).toHaveLength(beforeRetryCount);

    await system.dispose();
  });

  it("fails command dispatch when command invariants are violated", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-invariant-missing-thread"),
          threadId: ThreadId.make("thread-missing"),
          message: {
            messageId: asMessageId("msg-missing"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now(),
        }),
      ),
    ).rejects.toThrow("Thread 'thread-missing' does not exist");

    await system.dispose();
  });

  it("rejects duplicate thread creation", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-duplicate-create"),
        projectId: asProjectId("project-duplicate"),
        title: "Duplicate Project",
        workspaceRoot: "/tmp/project-duplicate",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-duplicate-1"),
        threadId: ThreadId.make("thread-duplicate"),
        projectId: asProjectId("project-duplicate"),
        title: "duplicate",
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

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-duplicate-2"),
          threadId: ThreadId.make("thread-duplicate"),
          projectId: asProjectId("project-duplicate"),
          title: "duplicate",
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
      ),
    ).rejects.toThrow("already exists");

    await system.dispose();
  });
});
