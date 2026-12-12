// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as waitForEventLoopTurn } from "node:timers/promises";

import {
  CODEX_SUBAGENT_THREAD_LIMIT_OPTION_ID,
  GROK_API_DRIVER_KIND,
  type ChatAttachment,
  ModelSelection,
  type ProviderThreadGoal,
  ProviderRuntimeEvent,
  ProviderSession,
  type ProviderSessionStartInput,
  type ProviderSendTurnInput,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import {
  ApprovalRequestId,
  CommandId,
  CheckpointRef,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  ManualFollowUpId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deriveServerPaths, ServerConfig } from "../../config.ts";
import { TextGenerationError } from "@cafecode/contracts";
import {
  ProviderAdapterPermissionModeChangePendingError,
  ProviderAdapterRequestError,
} from "../../provider/Errors.ts";
import { makeGrokAdapter } from "../../provider/grok/GrokAdapter.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBindingWithMetadata,
  type ProviderSessionDirectoryShape,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import { TextGeneration, type TextGenerationShape } from "../../textGeneration/TextGeneration.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import {
  isProviderInstanceMissingError,
  providerErrorLabel,
  providerErrorLabelFromInstanceHint,
  ProviderCommandReactorLive,
} from "./ProviderCommandReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerSettingsService } from "../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService, type GitWorkflowServiceShape } from "../../git/GitWorkflowService.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asApprovalRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asManualFollowUpId = (value: string): ManualFollowUpId => ManualFollowUpId.make(value);

function manualFollowUpCommands(suffix: string, createdAt: string) {
  const followUpId = asManualFollowUpId(`manual-follow-up-${suffix}`);
  const activationCommandId = CommandId.make(`cmd-manual-follow-up-activate-${suffix}`);
  const reservationCommandId = CommandId.make(`cmd-manual-follow-up-reserve-${suffix}`);
  const messageId = asMessageId(`manual-follow-up-message-${suffix}`);
  const dispatch = {
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    titleSeed: "Thread",
    runtimeMode: "approval-required" as const,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  };
  return {
    followUpId,
    activationCommandId,
    reserve: {
      type: "thread.manual-follow-up.reserve" as const,
      commandId: reservationCommandId,
      threadId: ThreadId.make("thread-1"),
      followUpId,
      messageId,
      dispatch,
      createdAt,
    },
    enqueue: {
      type: "thread.manual-follow-up.enqueue" as const,
      commandId: CommandId.make(`cmd-manual-follow-up-enqueue-${suffix}`),
      threadId: ThreadId.make("thread-1"),
      followUpId,
      reservationCommandId,
      message: {
        messageId,
        role: "user" as const,
        text: `manual follow-up ${suffix}`,
        attachments: [],
      },
      dispatch,
      createdAt,
    },
    activate: {
      type: "thread.manual-follow-up.activate" as const,
      commandId: activationCommandId,
      threadId: ThreadId.make("thread-1"),
      followUpId,
      // These reactor tests intentionally exercise an explicit operator
      // handoff from a thread with no materialized provider session. Automatic
      // draining is separately restricted to authoritative ready state.
      activationMode: "operator" as const,
      createdAt,
    },
  };
}

const deriveServerPathsSync = (baseDir: string, devUrl: URL | undefined) =>
  Effect.runSync(deriveServerPaths(baseDir, devUrl).pipe(Effect.provide(NodeServices.layer)));

// A full Turbo run can saturate Windows while each reactor harness initializes SQLite and
// applies migrations. Keep the tighter POSIX deadline, but allow Windows scheduling contention
// to delay the otherwise sub-second reactor work without turning it into a false failure.
const REACTOR_EXPECTATION_TIMEOUT_MS = process.platform === "win32" ? 10_000 : 2_000;

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = REACTOR_EXPECTATION_TIMEOUT_MS,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    if (await predicate()) {
      return;
    }
    if (performance.now() >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    // Reactor fibers can enqueue Node I/O while advancing. Yield a macrotask instead of
    // recursively spinning Effect fibers so the work under test gets a deterministic turn.
    await waitForEventLoopTurn();
  }
}

const LIVE_RUNTIME_OWNER_UUID = "0d1a3f5e-6b7c-4d8e-9f01-23456789abcd";

function liveRuntimeOwnerPayload(extra?: Record<string, unknown>): Record<string, unknown> {
  const nowIso = new Date().toISOString();
  return {
    ...extra,
    runtimeOwnerId: LIVE_RUNTIME_OWNER_UUID,
    // This process is guaranteed to be signal-addressable from itself, which is
    // exactly the liveness proof `hasLiveProviderRuntimeOwner` looks for.
    runtimeOwnerPid: process.pid,
    runtimeOwnerStartedAt: nowIso,
    runtimeOwnerHeartbeatAt: nowIso,
  };
}

function staleRuntimeOwnerPayload(extra?: Record<string, unknown>): Record<string, unknown> {
  const startedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const heartbeatAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  return {
    ...extra,
    runtimeOwnerId: LIVE_RUNTIME_OWNER_UUID,
    runtimeOwnerPid: process.pid,
    runtimeOwnerStartedAt: startedAt,
    runtimeOwnerHeartbeatAt: heartbeatAt,
  };
}

describe("ProviderCommandReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    OrchestrationEngineService | ProviderCommandReactor | ProjectionSnapshotQuery,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const createdStateDirs = new Set<string>();
  const createdBaseDirs = new Set<string>();

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    for (const stateDir of createdStateDirs) {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
    createdStateDirs.clear();
    for (const baseDir of createdBaseDirs) {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
    createdBaseDirs.clear();
  });

  describe("provider error attribution", () => {
    it("uses the current provider instance slug when current instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "codex_personal",
          modelSelectionInstanceId: "codex",
          sessionProvider: "codex",
        }),
      ).toBe("codex_personal");
    });

    it("uses the desired provider instance slug when desired instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "claude_openrouter",
        }),
      ).toBe("claude_openrouter");
    });

    it("uses the unknown driver kind when the resolved driver is not registered locally", () => {
      expect(providerErrorLabel("third_party_driver")).toBe("third_party_driver");
    });

    it("preserves provider daemon transport failures as operational errors", () => {
      const error = new ProviderAdapterRequestError({
        provider: "provider-daemon",
        method: "getInstanceInfo",
        detail: "connect ECONNREFUSED /tmp/provider-daemon.sock",
      });

      expect(isProviderInstanceMissingError(error)).toBe(false);
    });

    it("recognizes a typed remote registry miss", () => {
      const error = new ProviderAdapterRequestError({
        provider: "provider-daemon",
        method: "getInstanceInfo",
        detail: "ProviderUnsupportedError: provider instance is not configured",
        remoteErrorTag: "ProviderUnsupportedError",
      });

      expect(isProviderInstanceMissingError(error)).toBe(true);
    });
  });

  async function createHarness(input?: {
    readonly baseDir?: string;
    readonly threadModelSelection?: ModelSelection;
    readonly providerByInstance?: Readonly<Record<string, ProviderDriverKind>>;
    readonly missingProviderInstanceIds?: ReadonlySet<string>;
    readonly sessionModelSwitch?: "unsupported" | "in-session";
    readonly liveSteer?: "supported" | "unsupported";
    readonly getCapabilitiesFailureDetail?: string;
    readonly sendTurnFailureDetail?: string;
    readonly threadGoals?: "supported" | "unsupported";
    readonly startReactor?: boolean;
    readonly listSessions?: ProviderServiceShape["listSessions"];
    readonly listSessionsInventory?: ProviderServiceShape["listSessionsInventory"];
    readonly providerBindings?: ReadonlyArray<ProviderRuntimeBindingWithMetadata>;
  }) {
    const now = "2026-01-01T00:00:00.000Z";
    const baseDir = input?.baseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "t3code-reactor-"));
    createdBaseDirs.add(baseDir);
    const { stateDir, systemPromptPath } = deriveServerPathsSync(baseDir, undefined);
    createdStateDirs.add(stateDir);
    const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    let nextSessionIndex = 1;
    let nextGoalRevision = 1;
    const runtimeSessions: Array<ProviderSession> = [];
    let providerGoal: ProviderThreadGoal | null = null;
    const goalOperations: string[] = [];
    const modelSelection = input?.threadModelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    };
    const startSession = vi.fn((_: unknown, input: unknown) => {
      const sessionIndex = nextSessionIndex++;
      const resumeCursor =
        typeof input === "object" && input !== null && "resumeCursor" in input
          ? input.resumeCursor
          : undefined;
      const threadId =
        typeof input === "object" &&
        input !== null &&
        "threadId" in input &&
        typeof input.threadId === "string"
          ? ThreadId.make(input.threadId)
          : ThreadId.make(`thread-${sessionIndex}`);
      const inputModelSelection =
        typeof input === "object" && input !== null && "modelSelection" in input
          ? (input.modelSelection as ModelSelection | undefined)
          : undefined;
      const providerInstanceId =
        typeof input === "object" && input !== null && "providerInstanceId" in input
          ? (input.providerInstanceId as ProviderInstanceId | undefined)
          : inputModelSelection?.instanceId;
      const provider =
        typeof input === "object" &&
        input !== null &&
        "provider" in input &&
        typeof input.provider === "string"
          ? (input.provider as ProviderSession["provider"])
          : ProviderDriverKind.make(inputModelSelection?.instanceId ?? modelSelection.instanceId);
      const session: ProviderSession = {
        provider,
        ...(providerInstanceId ? { providerInstanceId } : {}),
        status: "ready" as const,
        runtimeMode:
          typeof input === "object" &&
          input !== null &&
          "runtimeMode" in input &&
          (input.runtimeMode === "approval-required" || input.runtimeMode === "full-access")
            ? input.runtimeMode
            : "full-access",
        ...(typeof input === "object" &&
        input !== null &&
        "cwd" in input &&
        typeof input.cwd === "string"
          ? { cwd: input.cwd }
          : {}),
        ...((inputModelSelection?.model ?? modelSelection.model)
          ? { model: inputModelSelection?.model ?? modelSelection.model }
          : {}),
        ...(typeof input === "object" &&
        input !== null &&
        "codexSubagentThreadLimit" in input &&
        typeof input.codexSubagentThreadLimit === "number"
          ? { codexSubagentThreadLimit: input.codexSubagentThreadLimit }
          : {}),
        threadId,
        resumeCursor: resumeCursor ?? { opaque: `resume-${sessionIndex}` },
        createdAt: now,
        updatedAt: now,
      };
      runtimeSessions.push(session);
      return Effect.succeed(session);
    });
    const sendTurn = vi.fn((sendInput: unknown) => {
      const threadId =
        typeof sendInput === "object" &&
        sendInput !== null &&
        "threadId" in sendInput &&
        typeof sendInput.threadId === "string"
          ? ThreadId.make(sendInput.threadId)
          : ThreadId.make("thread-1");
      if (input?.sendTurnFailureDetail !== undefined) {
        return Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "sendTurn",
            detail: input.sendTurnFailureDetail,
          }),
        );
      }
      return Effect.succeed({
        threadId,
        turnId: asTurnId("turn-1"),
      });
    });
    const steerTurn = vi.fn<ProviderServiceShape["steerTurn"]>((_) =>
      Effect.succeed({
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
      }),
    );
    const interruptTurn = vi.fn((_: unknown) => Effect.void);
    const getGoal = vi.fn<NonNullable<ProviderServiceShape["getGoal"]>>(() =>
      Effect.succeed(providerGoal),
    );
    const setGoal = vi.fn<NonNullable<ProviderServiceShape["setGoal"]>>((goalInput) => {
      const objective = goalInput.objective ?? providerGoal?.objective ?? "Test goal";
      const updatedAt = new Date(Date.parse(now) + nextGoalRevision++ * 1_000).toISOString();
      const nextGoal: ProviderThreadGoal = {
        threadId: goalInput.threadId,
        objective,
        status: goalInput.status ?? providerGoal?.status ?? "active",
        tokenBudget:
          goalInput.tokenBudget === undefined
            ? (providerGoal?.tokenBudget ?? null)
            : goalInput.tokenBudget,
        tokensUsed: providerGoal?.tokensUsed ?? 0,
        timeUsedSeconds: providerGoal?.timeUsedSeconds ?? 0,
        createdAt: providerGoal?.createdAt ?? updatedAt,
        updatedAt,
      };
      providerGoal = nextGoal;
      goalOperations.push("set");
      return Effect.succeed(nextGoal);
    });
    const clearGoal = vi.fn<NonNullable<ProviderServiceShape["clearGoal"]>>(() => {
      providerGoal = null;
      goalOperations.push("clear");
      return Effect.succeed({ cleared: true });
    });
    const respondToRequest = vi.fn<ProviderServiceShape["respondToRequest"]>(() => Effect.void);
    const respondToUserInput = vi.fn<ProviderServiceShape["respondToUserInput"]>(() => Effect.void);
    const stopSession = vi.fn((input: unknown) =>
      Effect.sync(() => {
        const threadId =
          typeof input === "object" && input !== null && "threadId" in input
            ? (input as { threadId?: ThreadId }).threadId
            : undefined;
        if (!threadId) {
          return;
        }
        const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
        if (index >= 0) {
          runtimeSessions.splice(index, 1);
        }
      }),
    );
    const renameBranch = vi.fn((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "newBranch" in input &&
          typeof input.newBranch === "string"
            ? input.newBranch
            : "renamed-branch",
      }),
    );
    const refreshStatus = vi.fn((_: string) =>
      Effect.succeed({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "renamed-branch",
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
    );
    const generateBranchName = vi.fn<TextGenerationShape["generateBranchName"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateBranchName",
          detail: "disabled in test harness",
        }),
      ),
    );
    const generateThreadTitle = vi.fn<TextGenerationShape["generateThreadTitle"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "disabled in test harness",
        }),
      ),
    );
    const getCapabilities = vi.fn<ProviderServiceShape["getCapabilities"]>((provider) =>
      input?.getCapabilitiesFailureDetail !== undefined
        ? Effect.fail(
            new ProviderAdapterRequestError({
              provider: String(provider),
              method: "getCapabilities",
              detail: input.getCapabilitiesFailureDetail,
            }),
          )
        : Effect.succeed({
            sessionModelSwitch: input?.sessionModelSwitch ?? "in-session",
            liveSteer: input?.liveSteer ?? "unsupported",
            threadGoals: input?.threadGoals ?? "unsupported",
          }),
    );

    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    const listSessions = input?.listSessions ?? (() => Effect.succeed(runtimeSessions));
    const providerBindings = new Map<string, ProviderRuntimeBindingWithMetadata>(
      (input?.providerBindings ?? []).map(
        (binding) => [String(binding.threadId), binding] as const,
      ),
    );
    const setProviderBinding = (binding: ProviderRuntimeBindingWithMetadata): void => {
      providerBindings.set(String(binding.threadId), binding);
    };
    const listBindings = vi.fn<ProviderSessionDirectoryShape["listBindings"]>(() =>
      Effect.succeed([...providerBindings.values()]),
    );
    const providerSessionDirectory: ProviderSessionDirectoryShape = {
      upsert: (binding) =>
        Effect.sync(() => {
          setProviderBinding({ ...binding, lastSeenAt: now } as ProviderRuntimeBindingWithMetadata);
        }),
      getProvider: (threadId) => {
        const binding = providerBindings.get(String(threadId));
        return binding === undefined
          ? Effect.die(new Error(`No provider binding for thread '${threadId}' in test`))
          : Effect.succeed(binding.provider);
      },
      getBinding: (threadId) =>
        Effect.succeed(Option.fromNullishOr(providerBindings.get(String(threadId)))),
      listThreadIds: () =>
        Effect.succeed([...providerBindings.values()].map((binding) => binding.threadId)),
      listBindings,
    };
    const service: ProviderServiceShape = {
      startSession: startSession as ProviderServiceShape["startSession"],
      sendTurn: sendTurn as ProviderServiceShape["sendTurn"],
      steerTurn: steerTurn as ProviderServiceShape["steerTurn"],
      interruptTurn: interruptTurn as ProviderServiceShape["interruptTurn"],
      respondToRequest: respondToRequest as ProviderServiceShape["respondToRequest"],
      respondToUserInput: respondToUserInput as ProviderServiceShape["respondToUserInput"],
      stopSession: stopSession as ProviderServiceShape["stopSession"],
      restartProviderRuntime: () => unsupported(),
      listSessions,
      listSessionsInventory:
        input?.listSessionsInventory ??
        (() =>
          listSessions().pipe(Effect.map((sessions) => ({ available: true, sessions }) as const))),
      getCapabilities,
      getInstanceInfo: (instanceId) => {
        const raw = String(instanceId);
        if (input?.missingProviderInstanceIds?.has(raw)) {
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: raw,
              method: "getInstanceInfo",
              detail: `Provider instance '${raw}' is not configured.`,
            }),
          );
        }
        const driverKind =
          input?.providerByInstance?.[raw] ??
          ProviderDriverKind.make(
            raw.startsWith("claude") ? "claudeAgent" : raw.startsWith("codex") ? "codex" : raw,
          );
        return Effect.succeed({
          instanceId,
          driverKind,
          displayName: undefined,
          enabled: true,
          continuationIdentity: {
            driverKind,
            continuationKey:
              driverKind === ProviderDriverKind.make("codex")
                ? "codex:home:/shared-codex"
                : `${driverKind}:instance:${instanceId}`,
          },
        });
      },
      rollbackConversation: () => unsupported(),
      getGoal,
      setGoal,
      clearGoal,
      get streamEvents() {
        return Stream.fromPubSub(runtimeEventPubSub);
      },
    };

    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolverLive),
      Layer.provide(SqlitePersistenceMemory),
    );
    const projectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(RepositoryIdentityResolverLive),
      Layer.provide(SqlitePersistenceMemory),
    );
    const layer = ProviderCommandReactorLive.pipe(
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(Layer.succeed(ProviderService, service)),
      Layer.provideMerge(Layer.succeed(ProviderSessionDirectory, providerSessionDirectory)),
      Layer.provideMerge(
        Layer.mock(GitWorkflowService)({
          renameBranch,
        } satisfies Partial<GitWorkflowServiceShape>),
      ),
      Layer.provideMerge(
        Layer.succeed(VcsStatusBroadcaster, {
          getStatus: () => Effect.die("getStatus should not be called in this test"),
          refreshLocalStatus: () =>
            Effect.die("refreshLocalStatus should not be called in this test"),
          refreshStatus,
          streamStatus: () => Stream.die("streamStatus should not be called in this test"),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(TextGeneration, {
          generateBranchName,
          generateThreadTitle,
        }),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      Layer.provideMerge(NodeServices.layer),
    );
    runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const reactor = await runtime.runPromise(Effect.service(ProviderCommandReactor));
    scope = await Effect.runPromise(Scope.make("sequential"));
    const startReactor = () => Effect.runPromise(reactor.start().pipe(Scope.provide(scope!)));
    if (input?.startReactor !== false) {
      await startReactor();
    }
    const drain = () => Effect.runPromise(reactor.drain);
    const markThreadReady = async (
      threadId = ThreadId.make("thread-1"),
      updatedAt = now,
    ): Promise<void> => {
      const snapshot = await Effect.runPromise(snapshotQuery.getSnapshot());
      const thread = snapshot.threads.find((entry) => entry.id === threadId);
      const session = thread?.session;
      if (!session) {
        throw new Error(`Cannot mark thread '${threadId}' ready without a projected session.`);
      }
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-ready-${crypto.randomUUID()}`),
          threadId,
          session: {
            ...session,
            status: "ready",
            activeTurnId: null,
            lastError: null,
            updatedAt,
          },
          createdAt: updatedAt,
        }),
      );
    };

    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot: "/tmp/provider-project",
        defaultModelSelection: modelSelection,
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );

    return {
      engine,
      snapshotQuery,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      startSession,
      sendTurn,
      getCapabilities,
      steerTurn,
      interruptTurn,
      getGoal,
      setGoal,
      clearGoal,
      goalOperations,
      respondToRequest,
      respondToUserInput,
      stopSession,
      renameBranch,
      refreshStatus,
      generateBranchName,
      generateThreadTitle,
      runtimeSessions,
      setProviderBinding,
      listBindings,
      stateDir,
      systemPromptPath,
      startReactor,
      drain,
      markThreadReady,
    };
  }

  it("removes a manual follow-up only after the provider accepts its turn", async () => {
    const harness = await createHarness();
    const commands = manualFollowUpCommands("accepted", "2026-01-01T00:00:01.000Z");

    await Effect.runPromise(harness.engine.dispatch(commands.reserve));
    await Effect.runPromise(harness.engine.dispatch(commands.enqueue));
    await Effect.runPromise(harness.engine.dispatch(commands.activate));

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.manualFollowUps.length === 0;
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.messages.filter(
        (message) => message.id === asMessageId("manual-follow-up-message-accepted"),
      ),
    ).toHaveLength(1);
  });

  it("requeues a manual follow-up when asynchronous provider delivery is rejected", async () => {
    const harness = await createHarness({
      sendTurnFailureDetail: "provider rejected the turn",
    });
    const commands = manualFollowUpCommands("rejected", "2026-01-01T00:00:01.000Z");

    await Effect.runPromise(harness.engine.dispatch(commands.reserve));
    await Effect.runPromise(harness.engine.dispatch(commands.enqueue));
    await Effect.runPromise(harness.engine.dispatch(commands.activate));

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.manualFollowUps[0]?.status === "queued" &&
        thread.session?.status === "ready" &&
        thread.session.lastError?.includes("provider rejected the turn") === true
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.manualFollowUps).toEqual([
      expect.objectContaining({
        id: commands.followUpId,
        status: "queued",
        activatedAt: null,
        activationCommandId: null,
      }),
    ]);
    expect(
      thread?.messages.filter(
        (message) => message.id === asMessageId("manual-follow-up-message-rejected"),
      ),
    ).toHaveLength(1);
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBe(true);
  });

  it("keeps an unresolved manual handoff out of automatic queue draining on restart", async () => {
    const harness = await createHarness({ startReactor: false });
    const commands = manualFollowUpCommands("restart-release", "2026-01-01T00:00:01.000Z");

    await Effect.runPromise(harness.engine.dispatch(commands.reserve));
    await Effect.runPromise(harness.engine.dispatch(commands.enqueue));
    await Effect.runPromise(harness.engine.dispatch(commands.activate));
    const beforeRestart = await harness.readModel();
    expect(beforeRestart.threads[0]?.manualFollowUps[0]).toEqual(
      expect.objectContaining({
        id: commands.followUpId,
        status: "handoff",
        activationCommandId: commands.activationCommandId,
      }),
    );

    // The provider can finish while a send receipt and terminal event are delayed.
    // A ready projection cannot prove this queued prompt was never delivered.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-ready-during-unresolved-handoff"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.startReactor();
    const automaticActivation = await Effect.runPromiseExit(
      harness.engine.dispatch({
        ...commands.activate,
        commandId: CommandId.make("cmd-automatic-retry-after-unresolved-handoff"),
        activationMode: "automatic-after-settlement",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    const afterRestart = await harness.readModel();
    expect(Exit.isFailure(automaticActivation)).toBe(true);
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(afterRestart.threads[0]?.manualFollowUps[0]).toMatchObject({
      id: commands.followUpId,
      status: "handoff",
      activationCommandId: commands.activationCommandId,
    });
    expect(
      afterRestart.threads[0]?.messages.filter(
        (message) => message.id === asMessageId("manual-follow-up-message-restart-release"),
      ),
    ).toHaveLength(1);
  });

  it("keeps an unresolved manual handoff when a newer provider turn has no exact receipt", async () => {
    const harness = await createHarness({ startReactor: false });
    const commands = manualFollowUpCommands("restart-accept", "2026-01-01T00:00:01.000Z");

    await Effect.runPromise(harness.engine.dispatch(commands.reserve));
    await Effect.runPromise(harness.engine.dispatch(commands.enqueue));
    await Effect.runPromise(harness.engine.dispatch(commands.activate));
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      model: "gpt-5-codex",
      threadId: ThreadId.make("thread-1"),
      resumeCursor: { opaque: "unrelated-runtime-state" },
      activeTurnId: asTurnId("possibly-unrelated-provider-turn"),
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:02.000Z",
    });

    await harness.startReactor();

    const afterRestart = await harness.readModel();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(afterRestart.threads[0]?.manualFollowUps[0]).toMatchObject({
      id: commands.followUpId,
      status: "handoff",
      activationCommandId: commands.activationCommandId,
    });
    expect(
      afterRestart.threads[0]?.messages.filter(
        (message) => message.id === asMessageId("manual-follow-up-message-restart-accept"),
      ),
    ).toHaveLength(1);
  });

  it("replaces a Codex goal with an ordered clear then active unbudgeted set", async () => {
    const harness = await createHarness({ threadGoals: "supported" });
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.set",
        commandId: CommandId.make("cmd-goal-create"),
        threadId,
        objective: "First objective",
        status: "active",
        tokenBudget: 10_000,
        expectedUpdatedAt: null,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return readModel.threads.some(
        (thread) => thread.id === threadId && thread.goal?.objective === "First objective",
      );
    });
    const firstReadModel = await harness.readModel();
    const firstGoal = firstReadModel.threads.find((thread) => thread.id === threadId)?.goal;
    expect(firstGoal).toBeDefined();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.set",
        commandId: CommandId.make("cmd-goal-replace"),
        threadId,
        objective: "Replacement objective",
        replaceExisting: true,
        expectedUpdatedAt: firstGoal?.updatedAt ?? null,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return readModel.threads.some(
        (thread) => thread.id === threadId && thread.goal?.objective === "Replacement objective",
      );
    });

    expect(harness.goalOperations).toEqual(["set", "clear", "set"]);
    expect(harness.setGoal.mock.calls[1]?.[0]).toEqual({
      threadId,
      objective: "Replacement objective",
      status: "active",
      tokenBudget: null,
    });
    const readModel = await harness.readModel();
    expect(readModel.threads.find((thread) => thread.id === threadId)?.goal).toMatchObject({
      objective: "Replacement objective",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
    });
  });

  it.each(["interrupted", "stopped"] as const)(
    "does not silently resume an active Codex goal from an operator %s barrier on startup",
    async (status) => {
      const harness = await createHarness({
        threadGoals: "supported",
        startReactor: false,
      });
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:01.000Z";

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.goal.sync",
          commandId: CommandId.make(`cmd-goal-sync-before-${status}-restart`),
          threadId,
          goal: {
            threadId,
            objective: "Do not restart this goal",
            status: "active",
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            createdAt,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-${status}-before-restart`),
          threadId,
          session: {
            threadId,
            status,
            providerName: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-01-01T00:00:02.000Z",
          },
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );

      await harness.startReactor();

      expect(harness.startSession).not.toHaveBeenCalled();
      const readModel = await harness.readModel();
      expect(readModel.threads.find((thread) => thread.id === threadId)?.session?.status).toBe(
        status,
      );
      expect(readModel.threads.find((thread) => thread.id === threadId)?.goal?.status).toBe(
        "active",
      );
    },
  );

  it("materializes a non-cancelled active Codex goal on startup without sending a hidden prompt", async () => {
    const harness = await createHarness({
      threadGoals: "supported",
      startReactor: false,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.sync",
        commandId: CommandId.make("cmd-active-goal-sync-before-restart"),
        threadId,
        goal: {
          threadId,
          objective: "Continue through provider-owned goal state",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await harness.startReactor();

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it.each(["absent", "ready", "connecting"] as const)(
    "preserves a pending start with %s inventory until delayed provider completion projects",
    async (status) => {
      const threadId = ThreadId.make("thread-1");
      const turnId = asTurnId("turn-completed-before-replay");
      const assistantId = asMessageId("assistant-completed-before-replay");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = "2026-01-01T00:00:00.000Z";
      const sessions: ReadonlyArray<ProviderSession> =
        status === "absent"
          ? []
          : [
              {
                provider: ProviderDriverKind.make("codex"),
                providerInstanceId,
                threadId,
                status,
                createdAt: now,
                updatedAt: now,
                runtimeMode: "approval-required",
              },
            ];
      const harness = await createHarness({
        startReactor: false,
        listSessions: () => Effect.succeed(sessions),
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-before-restart"),
          threadId,
          message: {
            messageId: asMessageId("user-message-before-restart"),
            role: "user",
            text: "hello before restart",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );

      const before = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(before?.session).toMatchObject({ status: "starting", activeTurnId: null });
      await harness.startReactor();
      const pending = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(pending?.session).toEqual(before?.session);
      expect(pending?.activities).toEqual(before?.activities);

      const startedAt = "2026-01-01T00:00:01.000Z";
      const completedAt = "2026-01-01T00:00:02.000Z";
      const finalText = "The provider completed this answer before replay.";
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-delayed-turn-start"),
            threadId,
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              providerInstanceId,
              runtimeMode: "approval-required",
              activeTurnId: turnId,
              lastError: null,
              updatedAt: startedAt,
            },
            createdAt: startedAt,
          });
          yield* harness.engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-delayed-assistant-complete"),
            threadId,
            messageId: assistantId,
            turnId,
            finalText,
            createdAt: completedAt,
          });
        }),
      );
      await harness.markThreadReady(threadId, completedAt);
      await harness.drain();

      const settled = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(settled?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: null,
      });
      expect(settled?.latestTurn).toMatchObject({ turnId, state: "completed" });
      expect(settled?.messages.filter((message) => message.id === assistantId)).toEqual([
        expect.objectContaining({ turnId, text: finalText, streaming: false }),
      ]);
      expect(
        settled?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
      ).toBe(false);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    },
  );

  it("preserves a successor projected during startup inspection of a pending start", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const successorTurnId = asTurnId("successor-turn");
    const now = "2026-01-01T00:00:00.000Z";
    const successorAt = "2026-01-01T00:00:02.000Z";
    const starting = {
      threadId,
      status: "starting" as const,
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "approval-required" as const,
      activeTurnId: null,
      lastError: null,
      updatedAt: now,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-pending-start-before-successor"),
        threadId,
        session: starting,
        createdAt: now,
      }),
    );

    const shellRead = harness.snapshotQuery.getShellSnapshot();
    const duringStartupRead = vi
      .spyOn(harness.snapshotQuery, "getShellSnapshot")
      .mockImplementationOnce(() =>
        shellRead.pipe(
          Effect.tap(() =>
            harness.engine
              .dispatch({
                type: "thread.session.set",
                commandId: CommandId.make("cmd-concurrent-successor-session"),
                threadId,
                session: {
                  ...starting,
                  status: "running",
                  activeTurnId: successorTurnId,
                  updatedAt: successorAt,
                },
                createdAt: successorAt,
              })
              .pipe(Effect.orDie),
          ),
        ),
      );
    try {
      await harness.startReactor();
      await harness.drain();
      expect(duringStartupRead).toHaveBeenCalled();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session).toMatchObject({
        status: "running",
        activeTurnId: successorTurnId,
        lastError: null,
        updatedAt: successorAt,
      });
      expect(thread?.latestTurn).toMatchObject({ turnId: successorTurnId, state: "running" });
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
      ).toBe(false);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    } finally {
      duringStartupRead.mockRestore();
    }
  });

  it("subscribes before startup recovery so newly accepted turns are not stranded", async () => {
    let releaseListSessions!: () => void;
    const listSessionsGate = new Promise<void>((resolve) => {
      releaseListSessions = resolve;
    });
    const listSessions = vi.fn(() =>
      Effect.promise(() => listSessionsGate).pipe(Effect.as<ReadonlyArray<ProviderSession>>([])),
    );
    const harness = await createHarness({
      listSessions,
      startReactor: false,
    });

    const startPromise = harness.startReactor();
    await waitFor(() => listSessions.mock.calls.length > 0);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-during-startup-recovery"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-during-startup-recovery"),
          role: "user",
          text: "Do not strand this prompt while startup recovery is running",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    releaseListSessions();
    await startPromise;
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.sendTurn).toHaveBeenCalledOnce();
  });

  it("delivers an accepted prompt through its durable binding when remote inventory masks a timeout as empty", async () => {
    const listSessions = vi.fn(() => Effect.succeed<ReadonlyArray<ProviderSession>>([]));
    const harness = await createHarness({
      listSessions,
      getCapabilitiesFailureDetail: "provider daemon request timed out",
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-ready-session-before-inventory-timeout"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-during-inventory-timeout"),
        threadId,
        message: {
          messageId: asMessageId("user-message-during-inventory-timeout"),
          role: "user",
          text: "Keep this accepted prompt moving",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.drain();
    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return thread?.session?.status === "running";
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.getCapabilities).not.toHaveBeenCalled();
    expect(harness.sendTurn).toHaveBeenCalledOnce();
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBe(false);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe(asTurnId("turn-1"));
  });

  it("preserves an unresolved running turn without sending until a user asks for new work", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const interruptedTurnId = asTurnId("turn-before-restart");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-running-turn-before-restart"),
        threadId,
        message: {
          messageId: asMessageId("user-message-running-before-restart"),
          role: "user",
          text: "work in progress before restart",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-session-before-restart"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: interruptedTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await harness.startReactor();
    await waitForEventLoopTurn();
    await harness.drain();

    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({ status: "running", activeTurnId: interruptedTurnId });
    expect(thread?.messages.map((message) => message.text)).toEqual([
      "work in progress before restart",
    ]);

    harness.steerTurn.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "turn/steer",
          detail: "Provider adapter request failed (codex) for turn/steer: no active turn to steer",
        }),
      ),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-manual-turn-after-unresolved-startup"),
        threadId,
        message: {
          messageId: asMessageId("manual-turn-after-unresolved-startup"),
          role: "user",
          text: "Start the next piece of work",
          attachments: [],
        },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ threadId, input: "Start the next piece of work" }),
    );
  });

  it("preserves a post-terminal steer of uncertain delivery without submitting it again", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-ended-before-steer");
    const messageId = asMessageId("possibly-delivered-steer");
    const startedAt = "2026-01-01T00:00:01.000Z";
    const completedAt = "2026-01-01T00:00:02.000Z";
    const steerCreatedAt = "2026-01-01T00:00:03.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-before-post-terminal-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-post-terminal-steer"),
        threadId,
        message: { messageId, role: "user", text: "Steer with uncertain receipt", attachments: [] },
        createdAt: steerCreatedAt,
      }),
    );
    await harness.markThreadReady(threadId, completedAt);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-previous-steer-send-diagnostic"),
        threadId,
        activity: {
          id: EventId.make("activity-previous-steer-send"),
          tone: "info",
          kind: "runtime.warning",
          summary: "Steer submitted as next turn",
          payload: {
            method: "turn/steer",
            recovery: "turn-start-after-no-local-active-turn",
            messageId,
          },
          turnId,
          // A later activity advances completedAt and masks the stale steer.
          createdAt: completedAt,
        },
        createdAt: completedAt,
      }),
    );
    expect(
      await Effect.runPromise(harness.snapshotQuery.getPostTerminalStaleSteerCandidateThreadIds()),
    ).toEqual([threadId]);

    await harness.startReactor();
    await waitForEventLoopTurn();
    await harness.drain();

    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.messages).toEqual([expect.objectContaining({ id: messageId, turnId })]);
    expect(thread?.latestTurn).toMatchObject({ turnId, state: "completed" });
  });

  it.each([true, false])(
    "preserves a running turn when startup only finds a ready checkpoint (match: %s)",
    async (matches) => {
      const harness = await createHarness({ startReactor: false });
      const threadId = ThreadId.make("thread-1");
      const turnId = asTurnId("running-before-restart");
      const checkpointTurnId = matches ? turnId : asTurnId("older-turn");
      const checkpointAt = "2026-01-01T00:00:01.000Z";
      const sessionAt = "2026-01-01T00:00:02.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-inherited-running-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: sessionAt,
          },
          createdAt: sessionAt,
        }),
      );
      // The async Git capture can finish after newer provider activity was projected.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("cmd-inherited-ready-checkpoint"),
          threadId,
          turnId: checkpointTurnId,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/cafe/test"),
          status: "ready",
          files: [],
          completedAt: checkpointAt,
          createdAt: sessionAt,
        }),
      );
      const before = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(before?.checkpoints).toEqual([
        expect.objectContaining({ turnId: checkpointTurnId, status: "ready" }),
      ]);
      expect(before?.latestTurn).toMatchObject({ turnId, state: "running" });
      expect(before?.session).toMatchObject({
        status: "running",
        activeTurnId: turnId,
        updatedAt: sessionAt,
      });

      await harness.startReactor();
      await harness.drain();

      const after = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(after?.session).toEqual(before?.session);
      expect(after?.latestTurn).toEqual(before?.latestTurn);
      expect(after?.checkpoints).toEqual(before?.checkpoints);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    },
  );

  it.each(["recorded", "selected", "unresolved target", "unresolved binding"] as const)(
    "preserves an unresolved turn with a %s provider route and accepts a later manual send",
    async (source) => {
      const codexInstance = ProviderInstanceId.make("codex");
      const paidInstance = ProviderInstanceId.make("paid_workspace");
      const missingInstance = ProviderInstanceId.make("unknown_workspace");
      const paidSelection = { instanceId: paidInstance, model: "grok-fixture" };
      const desiredSelection =
        source === "unresolved target"
          ? { ...paidSelection, instanceId: missingInstance }
          : source === "unresolved binding"
            ? { instanceId: codexInstance, model: "gpt-5.2-codex" }
            : paidSelection;
      const recordedInstance =
        source === "recorded"
          ? paidInstance
          : source === "unresolved binding"
            ? missingInstance
            : codexInstance;
      const harness = await createHarness({
        startReactor: false,
        providerByInstance: { [paidInstance]: GROK_API_DRIVER_KIND },
        missingProviderInstanceIds: new Set([missingInstance]),
        threadModelSelection: desiredSelection,
      });
      const threadId = ThreadId.make("thread-1");
      const turnId = asTurnId("orphaned-before-restart");
      const createdAt = "2026-01-01T00:00:01.000Z";
      const oldProvider =
        source === "recorded" ? GROK_API_DRIVER_KIND : ProviderDriverKind.make("codex");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("old-paid-turn"),
          threadId,
          message: {
            messageId: asMessageId("old-paid-message"),
            role: "user",
            text: "Prior message",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          modelSelection: desiredSelection,
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("old-paid-session"),
          threadId,
          session: {
            threadId,
            providerName: oldProvider,
            providerInstanceId: recordedInstance,
            status: "running",
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );

      harness.setProviderBinding({
        threadId,
        provider: oldProvider,
        providerInstanceId: recordedInstance,
        status: "running",
        runtimeMode: "approval-required",
        lastSeenAt: createdAt,
      });
      await harness.startReactor();
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: turnId });
      expect(thread?.messages.map((message) => message.text)).toEqual(["Prior message"]);

      await harness.markThreadReady(threadId, "2026-01-01T00:00:01.500Z");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("manual-paid-turn"),
          threadId,
          message: {
            messageId: asMessageId("manual-paid-message"),
            role: "user",
            text: "Manual send",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          modelSelection: paidSelection,
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          input: "Manual send",
          modelSelection: paidSelection,
        }),
      );
    },
  );

  it("does not continue a projected running turn while its provider runtime is still live", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("live-turn-after-backend-restart");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-live-turn-before-backend-restart"),
        threadId,
        message: {
          messageId: asMessageId("user-message-live-before-backend-restart"),
          role: "user",
          text: "provider is still working",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-live-session-before-backend-restart"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId,
      resumeCursor: { opaque: "live-runtime" },
      createdAt: now,
      updatedAt: now,
    });

    await harness.startReactor();
    await waitForEventLoopTurn();

    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.messages.some(
        (message) => message.text === "Club Code restarted, continue what you were doing",
      ),
    ).toBe(false);
  });

  it.each(["available", "reconnecting", "running successor"] as const)(
    "rejects Auto Nudge for a custom Grok instance with %s inventory",
    async (inventory) => {
      const instanceId = ProviderInstanceId.make("paid_workspace");
      const modelSelection = { instanceId, model: "grok-fixture" };
      const listSessionsInventory = vi.fn<ProviderServiceShape["listSessionsInventory"]>(() =>
        Effect.succeed({ available: true, sessions: [] }),
      );
      const harness = await createHarness({
        providerByInstance: { [instanceId]: GROK_API_DRIVER_KIND },
        threadModelSelection: modelSelection,
        listSessionsInventory,
      });
      const threadId = ThreadId.make("thread-1");
      const completedTurnId = asTurnId("paid-auto-nudge-completed-turn");
      const createdAt = "2026-01-01T00:00:01.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.auto-nudge.configure",
          commandId: CommandId.make("paid-auto-nudge-configure"),
          threadId,
          expectedAuthorityRevision: 0,
          mode: "steady-progress",
          prompt: "Continue",
          backgroundContinuation: false,
          maxRounds: 1,
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("paid-auto-nudge-checkpoint"),
          threadId,
          turnId: completedTurnId,
          completedAt: createdAt,
          checkpointRef: CheckpointRef.make("refs/cafe/test"),
          status: "ready",
          files: [],
          checkpointTurnCount: 1,
          createdAt,
        }),
      );
      listSessionsInventory.mockClear();
      if (inventory !== "available") {
        listSessionsInventory.mockImplementationOnce(() =>
          Effect.succeed({ available: false, sessions: [] }),
        );
      }
      if (inventory === "running successor") {
        listSessionsInventory.mockImplementationOnce(() =>
          Effect.succeed({
            available: true,
            sessions: [
              {
                threadId,
                provider: GROK_API_DRIVER_KIND,
                providerInstanceId: instanceId,
                runtimeMode: "approval-required",
                status: "running",
                activeTurnId: asTurnId("successor-turn"),
                createdAt,
                updatedAt: createdAt,
              },
            ],
          }),
        );
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.auto-nudge.dispatch",
          commandId: CommandId.make("paid-auto-nudge"),
          threadId,
          expectedAuthorityRevision: 1,
          completedTurnId,
          messageId: asMessageId("paid-auto-nudge"),
          dispatchSource: "foreground",
          createdAt,
        }),
      );
      await waitFor(async () => {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        return (
          thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ===
          true
        );
      });
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      if (inventory !== "available") {
        await waitFor(() => listSessionsInventory.mock.calls.length >= 2);
      }
      if (inventory === "running successor") {
        await waitForEventLoopTurn();
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        expect(thread?.session).toMatchObject({ status: "starting", activeTurnId: null });
        return;
      }
      await waitFor(async () => {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        return thread?.session?.status === "ready" && thread.session.activeTurnId === null;
      });

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("paid-manual-after-rejected-nudge"),
          threadId,
          message: {
            messageId: asMessageId("paid-manual-after-rejected-nudge"),
            role: "user",
            text: "Send manually",
            attachments: [],
          },
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          input: "Send manually",
          paidApiManualSendInstanceId: instanceId,
        }),
      );
    },
  );

  it.each(["restart-recovery", "startup-post-terminal-stale-steer", "manual without selection"])(
    "blocks an admitted %s command before opening a Grok session",
    async (source) => {
      const instanceId = ProviderInstanceId.make("paid_workspace");
      const modelSelection = { instanceId, model: "grok-fixture" };
      const harness = await createHarness({
        startReactor: false,
        providerByInstance: { [instanceId]: GROK_API_DRIVER_KIND },
        threadModelSelection: modelSelection,
      });
      const threadId = ThreadId.make("thread-1");
      const recoveredMessageId = asMessageId("paid-recovery-message");
      if (source === "startup-post-terminal-stale-steer") {
        const messages = [
          { messageId: recoveredMessageId, text: "Continue" },
          { messageId: asMessageId("newer-user-message"), text: "Newer message" },
        ];
        for (const [index, message] of messages.entries()) {
          const createdAt = `2026-01-01T00:00:00.00${index}Z`;
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(`existing-message-${index}`),
              threadId,
              message: { ...message, role: "user", attachments: [] },
              runtimeMode: "approval-required",
              interactionMode: "default",
              modelSelection,
              createdAt,
            }),
          );
          await harness.markThreadReady(threadId, createdAt);
        }
      }
      await harness.startReactor();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(
            source === "manual without selection"
              ? "manual-without-explicit-model"
              : `server:${source}:thread-1:stale-turn`,
          ),
          threadId,
          message: {
            messageId: recoveredMessageId,
            role: "user",
            text: "Continue",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          ...(source === "manual without selection" ? {} : { modelSelection }),
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await waitFor(async () => {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        return (
          thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ===
          true
        );
      });
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session).toMatchObject({ status: "ready", activeTurnId: null });
    },
  );

  it("skips restart recovery entirely when the provider session inventory is unavailable", async () => {
    const listSessionsInventory = vi.fn(() =>
      Effect.succeed({ available: false, sessions: [] as ReadonlyArray<ProviderSession> }),
    );
    const harness = await createHarness({ startReactor: false, listSessionsInventory });
    const threadId = ThreadId.make("thread-1");
    const interruptedTurnId = asTurnId("turn-during-daemon-stall");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-running-turn-before-inventory-outage"),
        threadId,
        message: {
          messageId: asMessageId("user-message-before-inventory-outage"),
          role: "user",
          text: "long provider turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-session-before-inventory-outage"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: interruptedTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await harness.startReactor();
    await waitForEventLoopTurn();
    await harness.drain();

    expect(harness.sendTurn).not.toHaveBeenCalled();
    // An unreachable daemon must not even be asked which bindings look orphaned.
    expect(harness.listBindings).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe(interruptedTurnId);
    expect(
      thread?.activities.some((activity) => activity.kind === "runtime.restart-recovery"),
    ).toBe(false);
  });

  it("does not continue a projected running turn while a durable runtime owner lease is live", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const interruptedTurnId = asTurnId("turn-owned-by-detached-daemon");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-running-turn-owned-by-daemon"),
        threadId,
        message: {
          messageId: asMessageId("user-message-owned-by-daemon"),
          role: "user",
          text: "the detached daemon still owns this",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-session-owned-by-daemon"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: interruptedTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    // The local ProviderService reports no session, but the shared directory
    // still carries a live owner lease from the process that owns the turn.
    harness.setProviderBinding({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      runtimePayload: liveRuntimeOwnerPayload({ activeTurnId: String(interruptedTurnId) }),
      lastSeenAt: now,
    });

    await harness.startReactor();
    await waitForEventLoopTurn();
    await harness.drain();

    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe(interruptedTurnId);
    expect(
      thread?.messages.some(
        (message) => message.text === "Club Code restarted, continue what you were doing",
      ),
    ).toBe(false);
  });

  it.each(["stale-running", "terminal-awaiting-replay"] as const)(
    "leaves the running projection and sends nothing when the provider binding is %s",
    async (bindingState) => {
      const harness = await createHarness({ startReactor: false });
      const threadId = ThreadId.make("thread-1");
      const interruptedTurnId = asTurnId("turn-with-stale-owner-lease");
      const now = "2026-01-01T00:00:00.000Z";

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-running-turn-stale-owner"),
          threadId,
          message: {
            messageId: asMessageId("user-message-stale-owner"),
            role: "user",
            text: "the owning daemon died",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-running-session-stale-owner"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: interruptedTurnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );
      harness.setProviderBinding({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: bindingState === "stale-running" ? "running" : "stopped",
        runtimeMode: "approval-required",
        // The daemon may clear its active turn before its terminal event is
        // applied by startup replay. Mirror that inventory/projection split.
        runtimePayload:
          bindingState === "stale-running"
            ? staleRuntimeOwnerPayload({ activeTurnId: String(interruptedTurnId) })
            : liveRuntimeOwnerPayload({ activeTurnId: null }),
        lastSeenAt: now,
      });

      await harness.startReactor();
      await waitForEventLoopTurn();
      await harness.drain();

      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: interruptedTurnId });
      if (bindingState === "terminal-awaiting-replay") {
        // Installing the delayed terminal projection must not start another turn.
        await harness.markThreadReady(threadId, "2026-01-01T00:00:01.000Z");
        await waitForEventLoopTurn();
        await harness.drain();
        const settledThread = (await harness.readModel()).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(settledThread?.session).toMatchObject({ status: "ready", activeTurnId: null });
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }
    },
  );

  it("never continues a stopped projected session after restart", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const stoppedTurnId = asTurnId("turn-stopped-by-user");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-running-turn-before-user-stop"),
        threadId,
        message: {
          messageId: asMessageId("user-message-before-user-stop"),
          role: "user",
          text: "the user pressed stop on this",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stopped-session-after-user-stop"),
        threadId,
        session: {
          threadId,
          status: "stopped",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: stoppedTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await harness.startReactor();
    await waitForEventLoopTurn();
    await harness.drain();

    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.messages.some(
        (message) => message.text === "Club Code restarted, continue what you were doing",
      ),
    ).toBe(false);
    expect(
      thread?.activities.some((activity) => activity.kind === "runtime.restart-recovery"),
    ).toBe(false);
  });

  it("switches providers instead of steering a stale active runtime turn", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      liveSteer: "supported",
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-claude-session-before-provider-switch"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    // The Claude runtime still reports an active turn while the projection has
    // already settled. Steering it would deliver the message to the outgoing
    // provider and silently drop the switch the user asked for.
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      runtimeMode: "approval-required",
      model: "claude-sonnet-4-6",
      activeTurnId: asTurnId("stale-claude-active-turn"),
      resumeCursor: { opaque: "resume-claude" },
      createdAt,
      updatedAt: createdAt,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-codex-provider-switch"),
        threadId,
        message: {
          messageId: asMessageId("user-message-codex-provider-switch"),
          role: "user",
          text: "continue with codex",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.6-sol",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect(harness.startSession).toHaveBeenCalledOnce();
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
      },
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
      },
    });
  });

  it("re-materializes the provider session when runtime mode changed during a provider stall", async () => {
    const harness = await createHarness({ listSessions: () => Effect.succeed([]) });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-ready-session-before-runtime-mode-change"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    // The durable binding records what the running session was actually started
    // with. During the stall the runtime-mode change never reached the provider.
    harness.setProviderBinding({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "full-access",
      runtimePayload: { cwd: null, additionalDirectories: [], model: "gpt-5-codex" },
      lastSeenAt: createdAt,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-after-runtime-mode-change"),
        threadId,
        message: {
          messageId: asMessageId("user-message-after-runtime-mode-change"),
          role: "user",
          text: "run this under the stricter mode",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    // The fabricated route would have skipped ensureSessionForThread and run
    // the turn under the previous, more permissive session.
    expect(harness.startSession).toHaveBeenCalledOnce();
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      runtimeMode: "approval-required",
    });
  });

  it("keeps the fabricated route when the durable binding still matches the thread settings", async () => {
    const harness = await createHarness({ listSessions: () => Effect.succeed([]) });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-ready-session-matching-binding"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    harness.setProviderBinding({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      runtimePayload: { cwd: null, additionalDirectories: [], model: "gpt-5-codex" },
      lastSeenAt: createdAt,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-matching-binding"),
        threadId,
        message: {
          messageId: asMessageId("user-message-matching-binding"),
          role: "user",
          text: "keep this accepted prompt moving",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession).not.toHaveBeenCalled();
  });

  it("reacts to thread.turn.start by ensuring session and sending provider turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-1"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      input: "hello reactor",
    });
    expect(harness.startSession.mock.calls[0]?.[0]).toEqual(ThreadId.make("thread-1"));
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it.each(["codex", "claudeAgent", "opencode"])(
    "forwards custom guidance through the correct channel for %s",
    async (provider) => {
      const harness = await createHarness({
        threadModelSelection: {
          instanceId: ProviderInstanceId.make(provider),
          model: "test-model",
        },
      });
      const now = "2026-01-01T00:00:00.000Z";
      const attachments = [
        {
          type: "image" as const,
          id: "attachment-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ] as unknown as ChatAttachment[];
      fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
      fs.writeFileSync(harness.systemPromptPath, "  Follow the repository rules.  \n", "utf8");

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-system-prompt"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-system-prompt"),
            role: "user",
            text: "implement the feature",
            attachments,
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );

      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId: ThreadId.make("thread-1"),
        input:
          provider === "opencode"
            ? "System prompt:\nFollow the repository rules.\n\nUser request:\nimplement the feature"
            : "implement the feature",
        attachments,
      });

      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(
        thread?.messages.find((message) => message.id === "user-message-system-prompt"),
      ).toEqual(
        expect.objectContaining({
          role: "user",
          text: "implement the feature",
        }),
      );
    },
  );

  it("keeps the same Grok API session for two supervised project turns without sending the workspace", async () => {
    const instanceId = ProviderInstanceId.make("grokApi");
    const modelSelection = { instanceId, model: "grok-fixture" };
    const harness = await createHarness({ threadModelSelection: modelSelection });
    const requests: string[] = [];
    const adapter = await Effect.runPromise(
      makeGrokAdapter({
        instanceId,
        enabled: true,
        model: modelSelection.model,
        resolveKey: async () => "xai-synthetic-fixture",
        fetch: async (_url, init) => {
          requests.push(String(init?.body));
          const id = "response-" + requests.length;
          const events = [
            {
              type: "response.created",
              response: { id, status: "in_progress", store: false, output: [] },
            },
            {
              type: "response.completed",
              response: {
                id,
                status: "completed",
                store: false,
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "reply" }],
                  },
                ],
              },
            },
          ];
          const body = events
            .map(
              (event, sequence_number) =>
                "event: " +
                event.type +
                "\ndata: " +
                JSON.stringify({ ...event, sequence_number }) +
                "\n\n",
            )
            .join("");
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
      }).pipe(Scope.provide(scope!)),
    );
    harness.startSession.mockImplementation((_, input) =>
      adapter.startSession(input as ProviderSessionStartInput).pipe(
        Effect.tap((session) =>
          Effect.sync(() => {
            harness.runtimeSessions.push(session);
          }),
        ),
        Effect.orDie,
      ),
    );
    harness.sendTurn.mockImplementation((input) =>
      adapter.sendTurn(input as ProviderSendTurnInput).pipe(Effect.orDie),
    );
    for (const text of ["first", "second"]) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("grok-" + text),
          threadId: ThreadId.make("thread-1"),
          message: { messageId: asMessageId("user-" + text), role: "user", text, attachments: [] },
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: new Date().toISOString(),
        }),
      );
      const expectedCount = text === "first" ? 1 : 2;
      await waitFor(
        () => harness.startSession.mock.calls.length > 1 || requests.length >= expectedCount,
      );
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(expectedCount);
      await waitFor(
        async () => (await Effect.runPromise(adapter.listSessions()))[0]?.status === "ready",
      );
      if (text === "second") break;
      await waitFor(async () =>
        Boolean((await harness.readModel()).threads[0]?.session?.activeTurnId),
      );
      const session = (await harness.readModel()).threads[0]?.session;
      if (!session?.activeTurnId) throw new Error("Missing projected turn.");
      const reply = {
        threadId: session.threadId,
        messageId: asMessageId("assistant-" + text),
        turnId: session.activeTurnId,
        createdAt: new Date().toISOString(),
      };
      await Effect.runPromise(
        harness.engine.dispatch({
          ...reply,
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("delta-" + text),
          delta: "reply",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          ...reply,
          type: "thread.message.assistant.complete",
          commandId: CommandId.make("complete-" + text),
        }),
      );
      await harness.markThreadReady(session.threadId, new Date().toISOString());
    }
    expect(harness.runtimeSessions[0]?.cwd).toContain("provider-project");
    expect(requests).toHaveLength(2);
    expect(requests.join("")).not.toContain("provider-project");
    expect(JSON.parse(requests[1]!).input).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "reply" },
      { role: "user", content: "second" },
    ]);
  });

  it.each(["opencode", "grokApi"])(
    "scopes the first cross-provider turn to the context allowed for %s",
    async (provider) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const now = "2026-01-01T00:00:00.000Z";
      fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
      fs.writeFileSync(harness.systemPromptPath, "Follow the repository rules.", "utf8");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("cmd-recovery-context-delta"),
          threadId,
          messageId: asMessageId("assistant-recovery-context"),
          turnId: asTurnId("prior-turn"),
          delta: "The previous session inspected the workspace.",
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.make("cmd-recovery-context-complete"),
          threadId,
          messageId: asMessageId("assistant-recovery-context"),
          turnId: asTurnId("prior-turn"),
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-recovery-context-session"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-recovery-context-start"),
          threadId,
          message: {
            messageId: asMessageId("user-recovery-context"),
            role: "user",
            text: "continue the work",
            attachments: [],
          },
          modelSelection: { instanceId: ProviderInstanceId.make(provider), model: "test-model" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      const sent = harness.sendTurn.mock.calls[0]?.[0];
      const sentInput =
        typeof sent === "object" && sent !== null && "input" in sent ? sent.input : undefined;
      if (provider === "grokApi") {
        expect(sentInput).toBe("continue the work");
        return;
      }
      expect(sentInput).toContain(
        "System prompt:\nFollow the repository rules.\n\nUser request:\n",
      );
      expect(sentInput).toContain("You are taking over an existing Club Code chat");
      expect(sentInput).toContain("Assistant:\nThe previous session inspected the workspace.");
      expect(sentInput).toContain("Current user request:\ncontinue the work");
    },
  );

  it("does not prepend a blank system prompt or apply the prompt to later provider turns", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
    fs.writeFileSync(harness.systemPromptPath, " \n\t\n", "utf8");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-blank-system-prompt"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-blank-system-prompt"),
          role: "user",
          text: "first message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      input: "first message",
    });

    await harness.markThreadReady();
    fs.writeFileSync(harness.systemPromptPath, "Now active", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-system-prompt-follow-up"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-system-prompt-follow-up"),
          role: "user",
          text: "second message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:01:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      input: "second message",
    });
  });

  it("routes turn starts through live steer when the Codex runtime still owns an active turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const runtimeActiveTurnId = asTurnId("runtime-active-turn");
    fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
    fs.writeFileSync(harness.systemPromptPath, "Do not inject into steers.", "utf8");
    harness.steerTurn.mockImplementationOnce((input) =>
      Effect.succeed({
        threadId: input.threadId,
        turnId: input.expectedTurnId,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: runtimeActiveTurnId,
      resumeCursor: { opaque: "resume-runtime-active" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-routed-to-steer"),
        threadId,
        message: {
          messageId: asMessageId("user-message-routed-to-steer"),
          role: "user",
          text: "this should steer the active turn",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toEqual({
      threadId,
      expectedTurnId: runtimeActiveTurnId,
      input: "this should steer the active turn",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return (
        thread?.session?.status === "running" &&
        thread.session.activeTurnId === runtimeActiveTurnId &&
        thread.activities.some(
          (activity) =>
            activity.kind === "runtime.warning" &&
            activity.summary === "Turn start routed to active steer",
        )
      );
    });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.latestTurn).toMatchObject({
      turnId: runtimeActiveTurnId,
      state: "running",
    });
    expect(thread?.messages.some((message) => message.id === "user-message-routed-to-steer")).toBe(
      true,
    );
  });

  it.each([
    "stale projection",
    "running projection",
    "running with two sends",
    "running with a native successor",
    "running in the requested mode",
  ])("routes a Claude send with a %s", async (projection) => {
    const modelSelection = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-sonnet-5",
    );
    const harness = await createHarness({
      liveSteer: "supported",
      threadModelSelection: modelSelection,
    });
    const now = "2026-01-01T00:00:01.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("prior-claude-turn");
    const session = {
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: modelSelection.instanceId,
      threadId,
      runtimeMode: "full-access",
      status: "running",
      activeTurnId,
      createdAt: now,
      updatedAt: now,
    } as const;
    harness.runtimeSessions.push(session);
    const firstAdmission = Promise.withResolvers<void>();
    const sameMode = projection === "running in the requested mode";
    harness.steerTurn.mockReturnValueOnce(
      Effect.promise(() => firstAdmission.promise).pipe(
        Effect.andThen(
          sameMode
            ? Effect.succeed({ threadId, turnId: activeTurnId })
            : Effect.fail(new ProviderAdapterPermissionModeChangePendingError()),
        ),
      ),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-claude-base-full-access"),
        threadId,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-claude-preferred-plan"),
        threadId,
        interactionMode: "plan",
        createdAt: now,
      }),
    );
    const projectActiveTurn = () =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-project-prior-claude-active"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: session.provider,
            providerInstanceId: session.providerInstanceId,
            runtimeMode: session.runtimeMode,
            activeTurnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );
    if (projection !== "stale projection") await projectActiveTurn();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-claude-plan-after-current"),
        threadId,
        message: {
          messageId: asMessageId("user-claude-plan-after-current"),
          role: "user",
          text: "Only plan this.",
          attachments: [],
        },
        modelSelection,
        interactionMode: "plan",
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
      expectedTurnId: activeTurnId,
      interactionMode: "plan",
      runtimeMode: "full-access",
    });
    expect(harness.sendTurn).not.toHaveBeenCalled();
    if (sameMode) {
      firstAdmission.resolve();
      await waitFor(async () =>
        (await harness.readModel()).threads.some((thread) =>
          thread.activities.some((entry) => entry.summary === "Turn start routed to active steer"),
        ),
      );
      expect((await harness.readModel()).threads[0]?.manualFollowUps).toEqual([]);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      return;
    }
    if (projection === "stale projection") await projectActiveTurn();
    const hasSecondSend =
      projection === "running with two sends" || projection === "running with a native successor";
    if (hasSecondSend) {
      if (projection === "running with a native successor") {
        harness.runtimeSessions[0] = { ...session, activeTurnId: asTurnId("native-successor") };
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("cmd-claude-preferred-default"),
          threadId,
          interactionMode: "default",
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-claude-later-default"),
          threadId,
          message: {
            messageId: asMessageId("user-claude-later-default"),
            role: "user",
            text: "Then run only the checks.",
            attachments: [],
          },
          modelSelection,
          interactionMode: "default",
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );
      await harness.drain();
      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
    }
    firstAdmission.resolve();
    const queuedAll = async () =>
      (await harness.readModel()).threads.find((thread) => thread.id === threadId)
        ?.manualFollowUps ?? [];
    const queued = async () => (await queuedAll())[0];
    await waitFor(async () => (await queued())?.status === "queued");
    if (hasSecondSend) {
      await waitFor(async () => (await queuedAll()).length === 2);
      expect((await queuedAll())[1]).toMatchObject({
        message: { messageId: "user-claude-later-default" },
        dispatch: { interactionMode: "default" },
      });
      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
    }
    const followUp = (await queued())!;
    expect(followUp).toMatchObject({
      status: "queued",
      message: { messageId: "user-claude-plan-after-current", text: "Only plan this." },
      dispatch: { modelSelection, runtimeMode: "full-access", interactionMode: "plan" },
    });
    const activeThread = (await harness.readModel()).threads.find(
      (thread) => thread.id === threadId,
    );
    expect(activeThread?.session).toMatchObject({ status: "running", activeTurnId });
    const activate = (suffix: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.manual-follow-up.activate",
          commandId: CommandId.make(`cmd-activate-deferred-claude-${suffix}`),
          threadId,
          followUpId: followUp.id,
          activationMode: "automatic-after-settlement",
          createdAt,
        }),
      );
    await expect(activate("early", "2026-01-01T00:00:01.500Z")).rejects.toThrow(
      /became active|not authoritatively ready/,
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-complete-prior-claude-turn"),
        threadId,
        turnId: activeTurnId,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("refs/cafe/test"),
        status: "ready",
        files: [],
        completedAt: "2026-01-01T00:00:02.000Z",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    harness.runtimeSessions[0] = { ...session, status: "ready", activeTurnId: undefined };
    await harness.markThreadReady(threadId, "2026-01-01T00:00:03.000Z");
    await activate("settled", "2026-01-01T00:00:04.000Z");
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      input: "Only plan this.",
      interactionMode: "plan",
    });
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    await waitFor(async () => (await queued())?.id !== followUp.id);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.messages.filter((entry) => entry.id === "user-claude-plan-after-current"),
    ).toHaveLength(1);
  });

  it("marks the turn running from sendTurn success when the provider omits turn.started", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-without-provider-started"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-without-provider-started"),
          role: "user",
          text: "hello without provider turn started event",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.session?.status === "running" &&
        thread.session.activeTurnId === asTurnId("turn-1") &&
        thread.latestTurn?.turnId === asTurnId("turn-1") &&
        thread.latestTurn.state === "running"
      );
    });

    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  it("generates a thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";
    harness.generateThreadTitle.mockReturnValue(Effect.succeed({ title: "Generated title" }));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-seed"),
        threadId: ThreadId.make("thread-1"),
        title: seededTitle,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      message: "Please investigate reconnect failures after restarting the session.",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Generated title"
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Generated title");
  });

  it("does not overwrite an existing custom thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-custom"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep this custom title",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-preserve"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-preserve"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep this custom title");
  });

  it("matches the client-seeded title even when the outgoing prompt is reformatted", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Fix reconnect spinner on resume";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({
        title: "Reconnect spinner resume bug",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-formatted-seed"),
        threadId: ThreadId.make("thread-1"),
        title: seededTitle,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-formatted"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-formatted"),
          role: "user",
          text: "[effort:high]\\n\\nFix reconnect spinner on resume",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Reconnect spinner resume bug"
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Reconnect spinner resume bug");
  });

  it("generates a worktree branch name for the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-branch"),
        threadId: ThreadId.make("thread-1"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    harness.generateBranchName.mockImplementation((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "modelSelection" in input &&
          typeof input.modelSelection === "object" &&
          input.modelSelection !== null &&
          "model" in input.modelSelection &&
          typeof input.modelSelection.model === "string"
            ? `feature/${input.modelSelection.model}`
            : "feature/generated",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-branch-model"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-branch-model"),
          role: "user",
          text: "Add a safer reconnect backoff.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateBranchName.mock.calls.length === 1);
    await waitFor(() => harness.refreshStatus.mock.calls.length === 1);
    expect(harness.generateBranchName.mock.calls[0]?.[0]).toMatchObject({
      message: "Add a safer reconnect backoff.",
    });
    expect(harness.refreshStatus.mock.calls[0]?.[0]).toBe("/tmp/provider-project-worktree");
  });

  it("forwards provider model options through session start and turn send", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const scenarios = [
      {
        name: "Codex reasoning and fast mode",
        threadId: ThreadId.make("thread-1"),
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
          { id: CODEX_SUBAGENT_THREAD_LIMIT_OPTION_ID, value: "64" },
        ]),
      },
      {
        name: "Claude effort",
        threadId: ThreadId.make("thread-options-claude-effort"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
      },
      {
        name: "Claude fast mode",
        threadId: ThreadId.make("thread-options-claude-fast"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
      },
    ] as const;

    for (const [index, scenario] of scenarios.entries()) {
      if (scenario.threadId !== ThreadId.make("thread-1")) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-create-${scenario.threadId}`),
            threadId: scenario.threadId,
            projectId: asProjectId("project-1"),
            title: scenario.name,
            modelSelection: scenario.modelSelection,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            branch: null,
            worktreePath: null,
            createdAt: now,
          }),
        );
      }

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-turn-options-${index}`),
          threadId: scenario.threadId,
          message: {
            messageId: asMessageId(`user-message-options-${index}`),
            role: "user",
            text: scenario.name,
            attachments: [],
          },
          modelSelection: scenario.modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );

      await waitFor(() => harness.startSession.mock.calls.length === index + 1);
      await waitFor(() => harness.sendTurn.mock.calls.length === index + 1);
      const sessionStartInput = harness.startSession.mock.calls[index]?.[1] as
        | ProviderSessionStartInput
        | undefined;
      expect(sessionStartInput, scenario.name).toMatchObject({
        modelSelection: scenario.modelSelection,
      });
      expect(sessionStartInput?.codexSubagentThreadLimit, scenario.name).toBe(
        scenario.modelSelection.instanceId === ProviderInstanceId.make("codex") ? 64 : undefined,
      );
      expect(harness.sendTurn.mock.calls[index]?.[0], scenario.name).toMatchObject({
        threadId: scenario.threadId,
        modelSelection: scenario.modelSelection,
      });
    }
  });

  it("forwards plan interaction mode to the provider turn request", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-interaction-mode-set-plan"),
        threadId: ThreadId.make("thread-1"),
        interactionMode: "plan",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-plan"),
          role: "user",
          text: "plan this change",
          attachments: [],
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "plan",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "plan",
    });
  });

  it("preserves the active session model when in-session model switching is unsupported", async () => {
    const harness = await createHarness({ sessionModelSwitch: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });
  });

  it("starts a first turn on the requested provider instance even when it differs from the thread model", async () => {
    const harness = await createHarness({
      threadModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-first"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-first"),
          role: "user",
          text: "hello claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBeUndefined();
  });

  it("reuses the same provider session when runtime mode is unchanged", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);
  });

  it("resumes idle Codex sessions when context changes and clears it for unknown models", async () => {
    const harness = await createHarness();
    const selections = [
      { model: "gpt-6-astra", options: [{ id: "contextWindow", value: "200k" }] },
      { model: "gpt-6-astra", options: [{ id: "contextWindow", value: "872k" }] },
      { model: "custom-local", options: [] },
    ];
    for (const [index, selected] of selections.entries()) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("context-" + index),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("context-user-" + index),
            role: "user",
            text: "Review the task.",
            attachments: [],
          },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), ...selected },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === index + 1);
      await harness.markThreadReady();
    }
    expect(harness.startSession).toHaveBeenCalledTimes(3);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: { options: [{ id: "contextWindow", value: "872k" }] },
    });
    expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: { model: "custom-local" },
    });
  });

  it("reconnects an idle legacy Codex session whose worker capacity was never recorded", async () => {
    const harness = await createHarness();
    for (const step of [1, 2]) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`legacy-worker-${step}`),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId(`legacy-worker-user-${step}`),
            role: "user",
            text: "Review the task.",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === step);
      if (step === 1) {
        await harness.markThreadReady();
        const { codexSubagentThreadLimit: _oldLimit, ...legacy } = harness.runtimeSessions[0]!;
        harness.runtimeSessions[0] = legacy;
      }
    }
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      codexSubagentThreadLimit: 16,
      resumeCursor: { opaque: "resume-1" },
    });
  });

  it("restarts an existing Codex thread on a compatible requested instance", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex_work"),
      resumeCursor: { opaque: "resume-1" },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
  });

  it("restarts the provider session when the thread workspace changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-1"),
          role: "user",
          text: "first in project root",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-worktree-change"),
        threadId: ThreadId.make("thread-1"),
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-2"),
          role: "user",
          text: "second in worktree",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project-worktree",
      resumeCursor: { opaque: "resume-1" },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("restarts claude sessions when claude effort changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "medium" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("starts a fresh provider session without resume state when a thread switches drivers", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-before-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-before-cross-provider-switch"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-claude-before-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-claude-before-cross-provider-switch"),
        turnId: asTurnId("turn-1"),
        delta: "Claude inspected the workspace and changed apps/server/src/provider.ts.",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-claude-complete-before-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-claude-before-cross-provider-switch"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      }),
    );
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      return (
        thread?.messages.some(
          (message) =>
            message.id === "assistant-message-claude-before-cross-provider-switch" &&
            message.role === "assistant" &&
            message.text.includes("Claude inspected the workspace") &&
            !message.streaming,
        ) ?? false
      );
    });
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-codex-after-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-codex-after-cross-provider-switch"),
          role: "user",
          text: "continue with codex",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
      },
    });
    const codexTurnInput = harness.sendTurn.mock.calls[1]?.[0];
    const codexPrompt =
      typeof codexTurnInput === "object" &&
      codexTurnInput !== null &&
      "input" in codexTurnInput &&
      typeof codexTurnInput.input === "string"
        ? codexTurnInput.input
        : "";
    expect(codexPrompt).toContain("You are taking over an existing Club Code chat");
    expect(codexPrompt).toContain("User:\nfirst claude turn");
    expect(codexPrompt).toContain("Assistant:\nClaude inspected the workspace");
    expect(codexPrompt).toContain("Current user request:\ncontinue with codex");
  });

  it("ignores stale unknown persisted session instances when starting the selected provider", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5",
        options: [
          { id: "effort", value: "max" },
          { id: "contextWindow", value: "1m" },
        ],
      },
      missingProviderInstanceIds: new Set(["codex"]),
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale-unknown-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError:
            "Thread 'thread-1' references unknown provider instance 'codex'. The instance is not configured in this build.",
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-after-stale-session-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-after-stale-session-instance"),
          role: "user",
          text: "continue with the selected Claude model",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5",
        options: [
          { id: "effort", value: "max" },
          { id: "contextWindow", value: "1m" },
        ],
      },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe(ProviderDriverKind.make("claudeAgent"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(thread?.session?.lastError).toBeNull();
  });

  it("restarts the provider session when runtime mode is updated on the thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-1"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      resumeCursor: { opaque: "resume-1" },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it("does not inject derived model options when restarting claude on runtime mode changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-runtime-mode-claude"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-claude-no-options"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("does not stop the active session when restart fails before rebind", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access-2"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-restart-failure-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-restart-failure-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) => Effect.fail("simulated restart failure") as never,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-restart-failure"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await harness.drain();

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(1);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("full-access");
  });

  it("starts a fresh provider session when a bound idle thread switches drivers", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    expect(harness.stopSession.mock.calls.length).toBe(0);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBe(false);
  });

  it("starts the requested provider after the existing thread session has stopped", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stopped-provider-switch"),
          role: "user",
          text: "continue with claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.startSession.mock.calls[0]?.[1]).not.toHaveProperty("resumeCursor");
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBe(false);
  });

  it.each([false, true])(
    "sends the interrupt once and records the provider acknowledgment (pending %s)",
    async (pending) => {
      const harness = await createHarness();
      if (pending)
        harness.interruptTurn.mockImplementationOnce(() =>
          Effect.die(new Error("Stop confirmation pending")),
        );
      const now = "2026-01-01T00:00:00.000Z";

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-1"),
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-turn-interrupt"),
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: now,
        }),
      );

      await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
      expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
        threadId: "thread-1",
        turnId: "turn-1",
      });
      await waitFor(async () => {
        const readModel = await harness.readModel();
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        return (
          thread?.activities.some(
            (activity) =>
              activity.kind ===
                (pending
                  ? "provider.turn.interrupt.failed"
                  : "provider.turn.interrupt.completed") &&
              (!pending || activity.summary === "Stop confirmation pending") &&
              activity.turnId === asTurnId("turn-1"),
          ) ?? false
        );
      });
      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
    },
  );

  it("pauses and durably synchronizes an active Codex goal after interrupt", async () => {
    const harness = await createHarness({ threadGoals: "supported" });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-with-active-goal");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.set",
        commandId: CommandId.make("cmd-goal-before-interrupt"),
        threadId,
        objective: "Continue autonomously",
        status: "active",
        tokenBudget: null,
        expectedUpdatedAt: null,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.setGoal.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-session-before-goal-interrupt"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-interrupt-active-goal"),
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    await waitFor(() => harness.setGoal.mock.calls.length === 2);
    expect(harness.setGoal.mock.calls[1]?.[0]).toEqual({
      threadId,
      status: "paused",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      // Goal synchronization precedes the separate interrupt-completed activity dispatch.
      return (
        thread?.goal?.status === "paused" &&
        thread.activities.some(
          (activity) =>
            activity.kind === "provider.turn.interrupt.completed" && activity.turnId === turnId,
        )
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.goal?.status).toBe("paused");
    expect(
      thread?.activities.some(
        (activity) =>
          activity.kind === "provider.turn.interrupt.completed" && activity.turnId === turnId,
      ),
    ).toBe(true);
  });

  it("retargets provider interrupts to the runtime active turn when projection is stale", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const projectedTurnId = asTurnId("projected-stale-turn");
    const runtimeActiveTurnId = asTurnId("runtime-active-turn");

    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: runtimeActiveTurnId,
      resumeCursor: { opaque: "resume-runtime-active" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale-interrupt"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: projectedTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-retarget"),
        threadId,
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId,
      turnId: runtimeActiveTurnId,
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.find(
        (activity) =>
          activity.kind === "runtime.warning" &&
          activity.summary === "Interrupt retargeted to provider active turn",
      ),
    ).toMatchObject({
      turnId: runtimeActiveTurnId,
      payload: {
        projectedTurnId,
        runtimeActiveTurnId,
      },
    });
  });

  it("falls back to the session active turn id for provider interrupts", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-fallback"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-from-session"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-fallback"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      turnId: "turn-from-session",
    });
  });

  it.each(["grokApi", "gemini", "axiom"] as const)(
    "keeps a stale explicit %s Stop from reaching the active successor",
    async (driver) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const instanceId = ProviderInstanceId.make("chat-workspace");
      const provider = ProviderDriverKind.make(driver);
      const staleTurnId = asTurnId("completed-turn");
      const successorTurnId = asTurnId("successor-turn");
      const createdAt = "2026-01-01T00:00:00.000Z";
      harness.runtimeSessions.push({
        provider,
        providerInstanceId: instanceId,
        status: "running",
        runtimeMode: "approval-required",
        threadId,
        activeTurnId: successorTurnId,
        createdAt,
        updatedAt: createdAt,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("chat-successor-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: provider,
            providerInstanceId: instanceId,
            runtimeMode: "approval-required",
            activeTurnId: successorTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("chat-stale-stop"),
          threadId,
          turnId: staleTurnId,
          createdAt,
        }),
      );
      await waitFor(async () => {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        return (
          thread?.activities.some(
            (activity) =>
              activity.kind === "provider.turn.interrupt.failed" && activity.turnId === staleTurnId,
          ) === true
        );
      });
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: successorTurnId });

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("chat-successor-stop"),
          threadId,
          turnId: successorTurnId,
          createdAt,
        }),
      );
      await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
      expect(harness.interruptTurn).toHaveBeenCalledWith({ threadId, turnId: successorTurnId });
    },
  );

  it("routes live steer requests to providers that support steering", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-steer"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-steer"),
          role: "user",
          text: "adjust course",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      expectedTurnId: asTurnId("turn-1"),
      input: "adjust course",
    });
  });

  it("routes an accepted steer through durable active-turn state when remote inventory masks a timeout as empty", async () => {
    const listSessions = vi.fn(() => Effect.succeed<ReadonlyArray<ProviderSession>>([]));
    const harness = await createHarness({
      listSessions,
      getCapabilitiesFailureDetail: "provider daemon request timed out",
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-during-daemon-read-timeout");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-before-steer-read-timeout"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-during-daemon-read-timeout"),
        threadId,
        message: {
          messageId: asMessageId("user-message-steer-during-daemon-read-timeout"),
          role: "user",
          text: "Keep this accepted steer moving",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(listSessions).toHaveBeenCalled();
    expect(harness.getCapabilities).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.steerTurn).toHaveBeenCalledOnce();
    expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      expectedTurnId: activeTurnId,
      input: "Keep this accepted steer moving",
    });
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
    ).toBe(false);
  });

  it("routes Codex steer while the active turn is running even when assistant text is closed", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-closed-assistant");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-late-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-complete-late-steer"),
        threadId,
        messageId: asMessageId("assistant-closed"),
        turnId: activeTurnId,
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-closed-assistant"),
        threadId,
        message: {
          messageId: asMessageId("user-message-late-steer"),
          role: "user",
          text: "new request after closed assistant output",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.messages.some((message) => message.id === "user-message-late-steer")).toBe(true);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      expectedTurnId: activeTurnId,
      input: "new request after closed assistant output",
    });
  });

  it("retries a Codex no-active-turn steer race as the next turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const staleTurnId = asTurnId("turn-stale");
    const messageId = asMessageId("user-message-stale-steer");
    harness.steerTurn.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "provider-daemon",
          method: "steerTurn",
          detail: "Provider adapter request failed (codex) for turn/steer: no active turn to steer",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: staleTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-stale"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "continue after the stale active turn",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      input: "continue after the stale active turn",
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
    ).toBe(false);
    expect(
      thread?.activities.find((activity) => activity.kind === "runtime.warning"),
    ).toMatchObject({
      summary: "Steer retried as next turn",
      payload: {
        recovery: "turn-start-after-no-active-turn",
        messageId,
        staleTurnId,
      },
      turnId: staleTurnId,
    });
    await waitFor(async () => {
      const updatedThread = (await harness.readModel()).threads.find(
        (entry) => entry.id === threadId,
      );
      return (
        updatedThread?.session?.status === "running" &&
        updatedThread.session.activeTurnId === "turn-1" &&
        updatedThread.latestTurn?.turnId === "turn-1" &&
        updatedThread.latestTurn.state === "running"
      );
    });
  });

  it.each(["running", "ready", "disappeared"] as const)(
    "keeps a steer for a %s Codex session from starting a selected Grok turn",
    async (status) => {
      const instanceId = ProviderInstanceId.make("paid_workspace");
      const harness = await createHarness({
        providerByInstance: { [instanceId]: GROK_API_DRIVER_KIND },
        threadModelSelection: { instanceId, model: "grok-fixture" },
        liveSteer: "supported",
      });
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:01.000Z";
      harness.steerTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "provider-daemon",
            method: "steerTurn",
            detail:
              "Provider adapter request failed (codex) for turn/steer: no active turn to steer",
          }),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("codex-session-before-paid-steer"),
          threadId,
          session: {
            threadId,
            status: status === "ready" ? "ready" : "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: status === "ready" ? null : asTurnId("stale-codex-turn"),
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      if (status === "disappeared") {
        const getThreadDetail = harness.snapshotQuery.getThreadDetailById;
        vi.spyOn(harness.snapshotQuery, "getThreadDetailById").mockImplementationOnce((id) =>
          getThreadDetail(id).pipe(
            Effect.map(
              Option.map((thread) => ({
                ...thread,
                session: thread.session && {
                  ...thread.session,
                  status: "ready" as const,
                  activeTurnId: null,
                },
              })),
            ),
          ),
        );
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make("steer-codex-after-paid-selection"),
          threadId,
          message: {
            messageId: asMessageId("stale-codex-steer"),
            role: "user",
            text: "Continue the Codex turn",
            attachments: [],
          },
          createdAt,
        }),
      );
      await waitFor(async () => {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        return (
          thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ===
          true
        );
      });
      expect(harness.steerTurn).toHaveBeenCalledTimes(status === "running" ? 1 : 0);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      if (status === "disappeared") {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        expect(thread?.activities).toContainEqual(
          expect.objectContaining({
            summary: "Steer submitted as next turn",
            payload: expect.objectContaining({ recovery: "turn-start-after-no-local-active-turn" }),
          }),
        );
      }
    },
  );

  it("treats stale steer commands on inactive sessions as the next turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const stoppedThreadId = ThreadId.make("thread-stopped-stale-steer");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-create-stopped-stale-steer-thread"),
        threadId: stoppedThreadId,
        projectId: asProjectId("project-1"),
        title: "Stopped stale steer",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );

    const scenarios = [
      {
        name: "ready session",
        threadId: ThreadId.make("thread-1"),
        status: "ready" as const,
        input: "this should become the next turn",
      },
      {
        name: "stopped session after restart",
        threadId: stoppedThreadId,
        status: "stopped" as const,
        input: "restart this conversation after app recovery",
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-set-${scenario.status}-for-stale-steer`),
          threadId: scenario.threadId,
          session: {
            threadId: scenario.threadId,
            status: scenario.status,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make(`cmd-turn-steer-${scenario.status}-session`),
          threadId: scenario.threadId,
          message: {
            messageId: asMessageId(`user-message-${scenario.status}-steer`),
            role: "user",
            text: scenario.input,
            attachments: [],
          },
          createdAt: now,
        }),
      );

      await waitFor(() => harness.sendTurn.mock.calls.length === index + 1);
      expect(harness.sendTurn.mock.calls[index]?.[0], scenario.name).toMatchObject({
        threadId: scenario.threadId,
        input: scenario.input,
      });
      const thread = (await harness.readModel()).threads.find(
        (entry) => entry.id === scenario.threadId,
      );
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
        scenario.name,
      ).toBe(false);
    }
    expect(harness.steerTurn.mock.calls.length).toBe(0);
  });

  it("spells out Codex review steer rejection as a retryable queued follow-up", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-review");
    harness.steerTurn.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("codex"),
          method: "turn/steer",
          detail: "cannot steer a review turn",
          cause: {
            code: -32600,
            errorMessage: "cannot steer a review turn",
            data: {
              message: "cannot steer a review turn",
              codexErrorInfo: {
                activeTurnNotSteerable: {
                  turnKind: "review",
                },
              },
              additionalDetails: null,
            },
          },
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-review-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-review"),
        threadId,
        message: {
          messageId: asMessageId("user-message-review-steer"),
          role: "user",
          text: "apply after review",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            activity.payload !== null &&
            typeof activity.payload === "object" &&
            "retryableFollowUp" in activity.payload,
        ) ?? false
      );
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const failure = thread?.activities.find(
      (activity) => activity.kind === "provider.turn.steer.failed",
    );
    expect(failure?.payload).toMatchObject({
      messageId: "user-message-review-steer",
      retryableFollowUp: true,
      retryAfter: "active-turn",
      codexNonSteerableTurnKind: "review",
    });
    expect(JSON.stringify(failure?.payload)).toContain("review active turn");
  });

  it("does not route steer requests to providers without live steering support", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-1");
    const harness = await createHarness({
      liveSteer: "unsupported",
      listSessions: () =>
        Effect.succeed([
          {
            threadId,
            status: "running",
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId,
            createdAt: now,
            updatedAt: now,
          },
        ]),
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-steer-unsupported"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-unsupported"),
        threadId,
        message: {
          messageId: asMessageId("user-message-steer-unsupported"),
          role: "user",
          text: "adjust course",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    expect(harness.steerTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const projectedThread = readModel.threads.find((entry) => entry.id === threadId);
    expect(projectedThread?.activities.at(-1)).toMatchObject({
      kind: "provider.turn.steer.failed",
      payload: {
        detail:
          "Club Code preserved this follow-up for automatic delivery after the active turn is ready.",
        messageId: "user-message-steer-unsupported",
        retryableFollowUp: true,
        retryAfter: "active-turn",
      },
    });
  });

  it("starts a fresh session when only projected session state exists", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stale"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stale"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("rejects active runtime sessions that are missing provider instance ids", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project",
      resumeCursor: { opaque: "resume-without-instance" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-instance"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("without a provider instance id"),
      },
    });
  });

  it("reacts to thread.approval.respond by forwarding provider approval response", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "accept",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToRequest.mock.calls.length === 1);
    expect(harness.respondToRequest.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "approval-request-1",
      decision: "accept",
    });
  });

  it("reacts to thread.user-input.respond by forwarding structured user input answers", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToUserInput.mock.calls.length === 1);
    expect(harness.respondToUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
      answers: {
        sandbox_mode: "workspace-write",
      },
    });
  });

  it("surfaces stale provider approval request failures without faking approval resolution", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToRequest.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("codex"),
          method: "session/request_permission",
          detail: "Unknown pending permission request: approval-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval-error"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-approval-requested"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-approval-requested"),
          tone: "approval",
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-request-1",
            requestKind: "command",
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond-stale"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "acceptForSession",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.approval.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.approval.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "approval-request-1",
      detail: expect.stringContaining("Stale pending approval request: approval-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "approval.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "approval-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  it("surfaces stale provider user-input failures without faking user-input resolution", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToUserInput.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("claudeAgent"),
          method: "item/tool/respondToUserInput",
          detail: "Unknown pending user-input request: user-input-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input-error"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-user-input-requested"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-user-input-requested"),
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            requestId: "user-input-request-1",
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
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond-stale"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.user-input.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.user-input.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "user-input-request-1",
      detail: expect.stringContaining("Stale pending user-input request: user-input-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "user-input.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "user-input-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  it("reacts to thread.session.stop by stopping provider session and clearing thread session state", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-stop"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-session-stop"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session).not.toBeNull();
    expect(thread?.session?.status).toBe("stopped");
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
    expect(thread?.session?.activeTurnId).toBeNull();
  });
});
