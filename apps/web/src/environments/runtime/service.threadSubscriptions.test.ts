import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { QueryClient } from "@tanstack/react-query";
import {
  DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
  DEFAULT_THREAD_AUTO_NUDGE_SUMMARY,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestrationThreadDetailSnapshot,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationThread,
  type OrchestrationThreadDetailSnapshot as OrchestrationThreadDetailSnapshotType,
  type OrchestrationThreadDetailSnapshotChunk,
  type OrchestrationThreadStreamItem,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockSubscribeThread = vi.fn();
const mockThreadUnsubscribe = vi.fn();
const mockCreateEnvironmentConnection = vi.fn();
const mockCreateWsRpcClient = vi.fn();
const mockWaitForSavedEnvironmentRegistryHydration = vi.fn();
const mockListSavedEnvironmentRecords = vi.fn();
const mockGetSavedEnvironmentRecord = vi.fn();
const mockReadSavedEnvironmentBearerToken = vi.fn();
const mockSavedEnvironmentRegistrySubscribe = vi.fn();
const mockGetPrimaryKnownEnvironment = vi.hoisted(() => vi.fn());
const mockFetchRemoteSessionState = vi.fn();
const mockConnectionReconnects: Array<ReturnType<typeof vi.fn>> = [];
let savedEnvironmentRegistryListener: (() => void) | null = null;

const encodeThreadDetailSnapshotJson = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationThreadDetailSnapshot),
);

function MockWsTransport() {
  return undefined;
}

vi.mock("../primary", () => ({
  getPrimaryKnownEnvironment: mockGetPrimaryKnownEnvironment,
}));

vi.mock("../remote/api", () => ({
  bootstrapRemoteBearerSession: vi.fn(),
  fetchRemoteEnvironmentDescriptor: vi.fn(),
  fetchRemoteSessionState: mockFetchRemoteSessionState,
  isRemoteEnvironmentAuthHttpError: vi.fn(() => false),
  resolveRemoteWebSocketConnectionUrl: vi.fn(async () => "ws://remote.example.test/ws"),
}));

vi.mock("./catalog", () => ({
  getSavedEnvironmentRecord: mockGetSavedEnvironmentRecord,
  hasSavedEnvironmentRegistryHydrated: vi.fn(() => true),
  listSavedEnvironmentRecords: mockListSavedEnvironmentRecords,
  persistSavedEnvironmentRecord: vi.fn(),
  readSavedEnvironmentBearerToken: mockReadSavedEnvironmentBearerToken,
  removeSavedEnvironmentBearerToken: vi.fn(),
  useSavedEnvironmentRegistryStore: {
    subscribe: mockSavedEnvironmentRegistrySubscribe,
    getState: () => ({
      upsert: vi.fn(),
      remove: vi.fn(),
      markConnected: vi.fn(),
      rename: vi.fn(),
    }),
  },
  useSavedEnvironmentRuntimeStore: {
    getState: () => ({
      ensure: vi.fn(),
      patch: vi.fn(),
      clear: vi.fn(),
    }),
  },
  waitForSavedEnvironmentRegistryHydration: mockWaitForSavedEnvironmentRegistryHydration,
  writeSavedEnvironmentBearerToken: vi.fn(),
}));

vi.mock("./connection", () => ({
  createEnvironmentConnection: mockCreateEnvironmentConnection,
}));

vi.mock("../../rpc/wsRpcClient", () => ({
  createWsRpcClient: mockCreateWsRpcClient,
}));

vi.mock("../../rpc/wsTransport", () => ({
  WsTransport: MockWsTransport,
}));

function makeThreadShellSnapshot(params: {
  readonly threadId: ThreadId;
  readonly sessionStatus?:
    | "idle"
    | "starting"
    | "running"
    | "ready"
    | "interrupted"
    | "stopped"
    | "error";
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly hasActionableProposedPlan?: boolean;
}): OrchestrationShellSnapshot {
  const projectId = ProjectId.make("project-1");
  const turnId = TurnId.make("turn-1");

  return {
    snapshotSequence: 1,
    projects: [],
    updatedAt: "2026-04-13T00:00:00.000Z",
    threads: [
      {
        id: params.threadId,
        projectId,
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        latestTurn:
          params.sessionStatus === "running"
            ? {
                turnId,
                state: "running",
                requestedAt: "2026-04-13T00:00:00.000Z",
                startedAt: "2026-04-13T00:00:01.000Z",
                completedAt: null,
                assistantMessageId: null,
              }
            : null,
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
        archivedAt: null,
        deletedAt: null,
        session: params.sessionStatus
          ? {
              threadId: params.threadId,
              status: params.sessionStatus,
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: params.sessionStatus === "running" ? turnId : null,
              lastError: null,
              updatedAt: "2026-04-13T00:00:00.000Z",
            }
          : null,
        latestUserMessageAt: null,
        hasPendingApprovals: params.hasPendingApprovals ?? false,
        hasPendingUserInput: params.hasPendingUserInput ?? false,
        hasActionableProposedPlan: params.hasActionableProposedPlan ?? false,
        autoNudge: DEFAULT_THREAD_AUTO_NUDGE_SUMMARY,
        manualFollowUpCount: 0,
      },
    ],
  };
}

function makeThreadDetail(params: {
  readonly threadId: ThreadId;
  readonly sessionStatus: "ready" | "running";
}): OrchestrationThread {
  const projectId = ProjectId.make("project-1");
  const turnId = TurnId.make("turn-1");
  const now = "2026-04-13T00:00:00.000Z";

  return {
    id: params.threadId,
    projectId,
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn:
      params.sessionStatus === "running"
        ? {
            turnId,
            state: "running",
            requestedAt: now,
            startedAt: "2026-04-13T00:00:01.000Z",
            completedAt: null,
            assistantMessageId: null,
          }
        : {
            turnId,
            state: "completed",
            requestedAt: now,
            startedAt: "2026-04-13T00:00:01.000Z",
            completedAt: "2026-04-13T00:00:02.000Z",
            assistantMessageId: null,
          },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    session: {
      threadId: params.threadId,
      status: params.sessionStatus,
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: params.sessionStatus === "running" ? turnId : null,
      lastError: null,
      updatedAt: now,
    },
    messages: [],
    activities: [],
    proposedPlans: [],
    checkpoints: [],
    autoNudge: DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
    manualFollowUps: [],
  };
}

function makeThreadSessionSetEvent(params: {
  readonly threadId: ThreadId;
  readonly sequence: number;
  readonly sessionStatus: "ready" | "running";
}): OrchestrationEvent {
  const turnId = TurnId.make("turn-1");
  const now = "2026-04-13T00:00:00.000Z";

  return {
    sequence: params.sequence,
    eventId: EventId.make(`event-thread-session-${params.sequence}`),
    aggregateKind: "thread",
    aggregateId: params.threadId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.session-set",
    payload: {
      threadId: params.threadId,
      session: {
        threadId: params.threadId,
        status: params.sessionStatus,
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: params.sessionStatus === "running" ? turnId : null,
        lastError: null,
        updatedAt: now,
      },
    },
  };
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return globalThis.btoa(binary);
}

async function makeThreadDetailSnapshotChunks(
  snapshot: OrchestrationThreadDetailSnapshotType,
): Promise<OrchestrationThreadDetailSnapshotChunk[]> {
  const bytes = new TextEncoder().encode(encodeThreadDetailSnapshotJson(snapshot));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const chunkCount = Math.ceil(bytes.byteLength / THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES);
  return Array.from({ length: chunkCount }, (_, chunkIndex) => {
    const start = chunkIndex * THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES;
    const end = Math.min(start + THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES, bytes.byteLength);
    return {
      kind: "snapshot-chunk" as const,
      snapshotSequence: snapshot.snapshotSequence,
      sha256,
      chunkIndex,
      chunkCount,
      encodedBytes: bytes.byteLength,
      data: encodeBase64(bytes.subarray(start, end)),
    };
  });
}

describe("retainThreadDetailSubscription", () => {
  beforeAll(async () => {
    await import("./service");
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockGetPrimaryKnownEnvironment.mockReturnValue({
      id: "env-1",
      label: "Primary environment",
      source: "window-origin",
      target: {
        httpBaseUrl: "http://127.0.0.1:3000/",
        wsBaseUrl: "ws://127.0.0.1:3000/",
      },
      environmentId: EnvironmentId.make("env-1"),
    });

    mockThreadUnsubscribe.mockImplementation(() => undefined);
    mockSubscribeThread.mockImplementation(() => mockThreadUnsubscribe);
    mockCreateWsRpcClient.mockReturnValue({
      server: {
        getConfig: vi.fn(async () => ({
          environment: {
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote env",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        })),
      },
      isHeartbeatFresh: vi.fn(() => true),
      orchestration: {
        subscribeThread: mockSubscribeThread,
      },
    });
    mockCreateEnvironmentConnection.mockImplementation((input) => {
      const reconnect = vi.fn(async () => undefined);
      mockConnectionReconnects.push(reconnect);
      if (input.kind === "saved") {
        queueMicrotask(async () => {
          input.onConfigSnapshot?.(await input.client.server.getConfig());
        });
      }
      return {
        kind: input.kind,
        environmentId: input.knownEnvironment.environmentId,
        knownEnvironment: input.knownEnvironment,
        client: input.client,
        ensureBootstrapped: vi.fn(async () => undefined),
        reconnect,
        dispose: vi.fn(async () => undefined),
      };
    });
    savedEnvironmentRegistryListener = null;
    mockSavedEnvironmentRegistrySubscribe.mockImplementation((listener: () => void) => {
      savedEnvironmentRegistryListener = listener;
      return () => {
        if (savedEnvironmentRegistryListener === listener) {
          savedEnvironmentRegistryListener = null;
        }
      };
    });
    mockWaitForSavedEnvironmentRegistryHydration.mockResolvedValue(undefined);
    mockListSavedEnvironmentRecords.mockReturnValue([]);
    mockGetSavedEnvironmentRecord.mockReturnValue(null);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue(null);
    mockFetchRemoteSessionState.mockResolvedValue({
      authenticated: true,
      role: "client",
    });
    mockConnectionReconnects.length = 0;
  });

  afterEach(async () => {
    const { resetEnvironmentServiceForTests } = await import("./service");
    const { useStore } = await import("../../store");
    await resetEnvironmentServiceForTests();
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps thread detail subscriptions warm across releases until idle eviction", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-1");

    const releaseFirst = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);
    expect(mockSubscribeThread).toHaveBeenLastCalledWith({ threadId }, expect.any(Function), {
      retryNonTransportErrors: true,
      onStreamEnd: expect.any(Function),
    });

    releaseFirst();
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    const releaseSecond = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);

    releaseSecond();
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(28 * 60 * 1000);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("releases idle history and rehydrates the same cursor without replay from the old stream", async () => {
    const { retainThreadDetailSubscription, startEnvironmentConnectionService } =
      await import("./service");
    const { selectThreadByRef, useStore } = await import("../../store");
    const { useComposerDraftStore } = await import("../../composerDraftStore");
    const { useUiStateStore } = await import("../../uiStateStore");
    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-detail-eviction");
    const threadRef = scopeThreadRef(environmentId, threadId);
    const threadKey = scopedThreadKey(threadRef);
    const connectionInput = mockCreateEnvironmentConnection.mock.calls[0]![0];
    connectionInput.syncShellSnapshot(
      makeThreadShellSnapshot({ threadId, sessionStatus: "ready" }),
      environmentId,
    );

    const detail = makeThreadDetail({ threadId, sessionStatus: "ready" });
    const messageId = MessageId.make("completed-message");
    const snapshot: OrchestrationThreadStreamItem = {
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 20,
        thread: {
          ...detail,
          messages: [
            {
              id: messageId,
              role: "assistant",
              text: "Completed response",
              turnId: TurnId.make("turn-1"),
              streaming: false,
              createdAt: detail.createdAt,
              updatedAt: detail.updatedAt,
            },
          ],
        },
      },
    };

    const release = retainThreadDetailSubscription(environmentId, threadId);
    const oldStream = mockSubscribeThread.mock.calls[0]![1] as (
      item: OrchestrationThreadStreamItem,
    ) => void;
    oldStream(snapshot);
    const chunks = await makeThreadDetailSnapshotChunks({
      snapshotSequence: 98,
      thread: { ...detail, title: "Late obsolete snapshot" },
    });
    let resolveDigest!: (digest: ArrayBuffer) => void;
    const delayedDigest = new Promise<ArrayBuffer>((resolve) => {
      resolveDigest = resolve;
    });
    vi.spyOn(globalThis.crypto.subtle, "digest").mockReturnValueOnce(delayedDigest);
    for (const chunk of chunks) {
      oldStream(chunk);
    }
    useComposerDraftStore.getState().setPrompt(threadRef, "Unsent draft");
    useUiStateStore.getState().markThreadVisited(threadKey, detail.updatedAt);
    useStore.getState().setThreadBranch(threadRef, "optimistic-branch", null);
    const getEnvironment = () => useStore.getState().environmentStateById[environmentId]!;
    const getThread = () => selectThreadByRef(useStore.getState(), threadRef)!;
    const shell = getEnvironment().threadShellById[threadId];
    const sidebar = getEnvironment().sidebarThreadSummaryById[threadId];
    expect(getThread().messages[0]?.text).toBe("Completed response");

    release();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);
    expect(getEnvironment().messageIdsByThreadId[threadId]).toBeUndefined();
    expect(getEnvironment().activityIdsByThreadId[threadId]).toBeUndefined();
    expect(getEnvironment().turnDiffIdsByThreadId[threadId]).toBeUndefined();
    expect(getEnvironment().threadShellById[threadId]).toBe(shell);
    expect(getEnvironment().sidebarThreadSummaryById[threadId]).toBe(sidebar);
    expect(getThread().branch).toBe("optimistic-branch");
    expect(getThread().latestTurn?.state).toBe("completed");
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
      "Unsent draft",
    );
    expect(useUiStateStore.getState().threadLastVisitedAtById[threadKey]).toBe(detail.updatedAt);

    const releaseReopen = retainThreadDetailSubscription(environmentId, threadId);
    const newStream = mockSubscribeThread.mock.calls[1]![1] as typeof oldStream;
    oldStream({ ...snapshot, snapshot: { ...snapshot.snapshot, snapshotSequence: 99 } });
    oldStream({
      kind: "event",
      event: makeThreadSessionSetEvent({ threadId, sequence: 100, sessionStatus: "running" }),
    });
    expect(getThread().messages).toEqual([]);
    newStream(snapshot);
    resolveDigest(
      Uint8Array.from(chunks[0]!.sha256.match(/../g)!, (octet) => Number.parseInt(octet, 16))
        .buffer,
    );
    await vi.advanceTimersByTimeAsync(16);
    vi.restoreAllMocks();
    expect(getThread().messages[0]?.text).toBe("Completed response");
    expect(getThread().title).toBe("Thread");
    expect(getThread().branch).toBe("optimistic-branch");
    expect(getThread().session?.orchestrationStatus).toBe("ready");

    newStream({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 21,
        thread: {
          ...snapshot.snapshot.thread,
          branch: "confirmed",
          updatedAt: "2026-04-14T00:00:00.000Z",
        },
      },
    });
    expect(getThread().branch).toBe("confirmed");

    releaseReopen();
    useComposerDraftStore.getState().setPrompt(threadRef, "");
    useUiStateStore.getState().clearThreadUi(threadKey);
    stop();
  });

  it("keeps an observed background task attached after its parent turn settles", async () => {
    const { retainThreadDetailSubscription, startEnvironmentConnectionService } =
      await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-background-task");
    const release = retainThreadDetailSubscription(environmentId, threadId);
    const stream = mockSubscribeThread.mock.calls[0]![1] as (
      item: OrchestrationThreadStreamItem,
    ) => void;
    const detail = makeThreadDetail({ threadId, sessionStatus: "ready" });
    const started = {
      id: EventId.make("task-started"),
      kind: "task.started",
      tone: "info" as const,
      summary: "Task started",
      payload: { taskId: "task-1" },
      turnId: TurnId.make("turn-1"),
      createdAt: detail.createdAt,
      sequence: 19,
    };
    stream({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 20,
        thread: { ...detail, activities: [started] },
      },
    });
    release();
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    stream({
      kind: "event",
      event: {
        ...makeThreadSessionSetEvent({ threadId, sequence: 21, sessionStatus: "ready" }),
        type: "thread.activity-appended",
        payload: {
          threadId,
          activity: {
            ...started,
            id: EventId.make("task-completed"),
            kind: "task.completed",
            summary: "Task completed",
            sequence: 21,
          },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);
    stop();
  });

  it("ignores stale thread detail events already covered by the snapshot", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");
    const { useStore } = await import("../../store");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-stale-detail");

    const release = retainThreadDetailSubscription(environmentId, threadId);
    const callback = mockSubscribeThread.mock.calls[0]?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    expect(callback).toBeDefined();
    if (!callback) {
      throw new Error("Expected thread subscription callback.");
    }

    callback({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 20,
        thread: makeThreadDetail({ threadId, sessionStatus: "ready" }),
      },
    });
    callback({
      kind: "event",
      event: makeThreadSessionSetEvent({
        threadId,
        sequence: 19,
        sessionStatus: "running",
      }),
    });

    const session =
      useStore.getState().environmentStateById[environmentId]?.threadSessionById[threadId];
    const turnState =
      useStore.getState().environmentStateById[environmentId]?.threadTurnStateById[threadId];
    expect(session?.status).toBe("ready");
    expect(session?.activeTurnId).toBeUndefined();
    expect(turnState?.latestTurn?.state).toBe("completed");

    release();
    stop();
    await resetEnvironmentServiceForTests();
  });

  it("hydrates an oversized snapshot in chunks before applying buffered live events", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");
    const { useStore } = await import("../../store");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-chunked-detail");
    const thread = makeThreadDetail({ threadId, sessionStatus: "running" });
    const largeText = `prefix🙂${"x".repeat(THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES + 128)}`;
    const messageId = MessageId.make("message-chunked-detail");
    const snapshot: OrchestrationThreadDetailSnapshotType = {
      snapshotSequence: 20,
      thread: {
        ...thread,
        messages: [
          {
            id: messageId,
            role: "assistant",
            text: largeText,
            turnId: TurnId.make("turn-1"),
            streaming: false,
            createdAt: "2026-04-13T00:00:00.000Z",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
      },
    };
    const chunks = await makeThreadDetailSnapshotChunks(snapshot);
    expect(chunks.length).toBeGreaterThan(1);

    const release = retainThreadDetailSubscription(environmentId, threadId);
    const callback = mockSubscribeThread.mock.calls[0]?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    if (!callback) {
      throw new Error("Expected thread subscription callback.");
    }

    callback(chunks[0]!);
    callback({
      kind: "event",
      event: makeThreadSessionSetEvent({
        threadId,
        sequence: 21,
        sessionStatus: "ready",
      }),
    });
    expect(
      useStore.getState().environmentStateById[environmentId]?.messageIdsByThreadId[threadId],
    ).toBe(undefined);

    for (const chunk of chunks.slice(1)) {
      callback(chunk);
    }
    await vi.waitFor(() => {
      expect(
        useStore.getState().environmentStateById[environmentId]?.messageByThreadId[threadId]?.[
          messageId
        ]?.text,
      ).toBe(largeText);
    });
    await vi.runOnlyPendingTimersAsync();
    expect(
      useStore.getState().environmentStateById[environmentId]?.threadSessionById[threadId]?.status,
    ).toBe("ready");
    expect(
      useStore.getState().environmentStateById[environmentId]?.messageByThreadId[threadId]?.[
        messageId
      ]?.text,
    ).toBe(largeText);

    release();
    stop();
    await resetEnvironmentServiceForTests();
  });

  it("does not start the primary connection until the known environment has an id", async () => {
    mockGetPrimaryKnownEnvironment.mockReturnValue({
      id: "env-1",
      label: "Primary environment",
      source: "window-origin",
      target: {
        httpBaseUrl: "http://127.0.0.1:3000/",
        wsBaseUrl: "ws://127.0.0.1:3000/",
      },
    });
    const {
      listEnvironmentConnections,
      resetEnvironmentServiceForTests,
      startEnvironmentConnectionService,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());

    expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
    expect(listEnvironmentConnections()).toEqual([]);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("keeps non-idle thread detail subscriptions attached until the thread becomes idle", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-active");

    const connectionInput = mockCreateEnvironmentConnection.mock.calls[0]?.[0];
    expect(connectionInput).toBeDefined();

    connectionInput.syncShellSnapshot(
      makeThreadShellSnapshot({
        threadId,
        sessionStatus: "ready",
        hasPendingApprovals: true,
      }),
      environmentId,
    );

    const release = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    connectionInput.applyShellEvent(
      {
        kind: "thread-upserted",
        sequence: 2,
        thread: makeThreadShellSnapshot({
          threadId,
          sessionStatus: "idle",
        }).threads[0]!,
      },
      environmentId,
    );

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("reattaches retained thread detail subscriptions after a saved environment reconnect replaces the client", async () => {
    const environmentId = EnvironmentId.make("env-remote");
    const threadId = ThreadId.make("thread-reconnect");
    const record = {
      environmentId,
      label: "Remote env",
      httpBaseUrl: "http://remote.example.test",
      wsBaseUrl: "ws://remote.example.test",
      createdAt: "2026-05-01T00:00:00.000Z",
      lastConnectedAt: "2026-05-01T00:00:00.000Z",
    };
    mockListSavedEnvironmentRecords.mockReturnValue([record]);
    mockGetSavedEnvironmentRecord.mockReturnValue(record);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("bearer-token");

    const {
      disconnectSavedEnvironment,
      listEnvironmentConnections,
      reconnectSavedEnvironment,
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    savedEnvironmentRegistryListener?.();
    await vi.waitFor(() => {
      expect(mockCreateEnvironmentConnection).toHaveBeenCalledTimes(2);
      expect(
        listEnvironmentConnections().some(
          (connection) => connection.environmentId === environmentId,
        ),
      ).toBe(true);
    });

    const release = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);

    const { useStore } = await import("../../store");
    const messageId = MessageId.make("recovered-answer");
    const publishSnapshot = (index: number, sequence: number, text: string, streaming: boolean) => {
      const receive = mockSubscribeThread.mock.calls[index]?.[1] as
        | ((item: OrchestrationThreadStreamItem) => void)
        | undefined;
      if (!receive) throw new Error("Missing retained subscription");
      receive({
        kind: "snapshot",
        snapshot: {
          snapshotSequence: sequence,
          thread: {
            ...makeThreadDetail({ threadId, sessionStatus: streaming ? "running" : "ready" }),
            messages: [
              {
                id: messageId,
                role: "assistant",
                text,
                turnId: TurnId.make("turn-1"),
                streaming,
                createdAt: "2026-04-13T00:00:00.000Z",
                updatedAt: "2026-04-13T00:00:00.000Z",
              },
            ],
          },
        },
      });
      return receive;
    };
    publishSnapshot(0, 20, "prefixsuffix", true);
    expect(
      useStore.getState().environmentStateById[environmentId]?.messageByThreadId[threadId]?.[
        messageId
      ]?.text,
    ).toBe("prefixsuffix");

    await disconnectSavedEnvironment(environmentId);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);
    expect(
      listEnvironmentConnections().some((connection) => connection.environmentId === environmentId),
    ).toBe(false);

    const reconnectPromise = reconnectSavedEnvironment(environmentId);
    await reconnectPromise;
    expect(mockCreateEnvironmentConnection).toHaveBeenCalledTimes(3);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(2);
    const current = publishSnapshot(1, 100034, "prefix middle suffix", false);
    current({
      kind: "event",
      event: makeThreadSessionSetEvent({ threadId, sequence: 100033, sessionStatus: "running" }),
    });
    publishSnapshot(1, 100034, "prefix middle suffix", false);
    await vi.runOnlyPendingTimersAsync();
    const state = useStore.getState().environmentStateById[environmentId];
    expect(state?.messageIdsByThreadId[threadId]).toEqual([messageId]);
    expect(state?.messageByThreadId[threadId]?.[messageId]).toMatchObject({
      text: "prefix middle suffix",
      streaming: false,
    });
    expect(state?.threadSessionById[threadId]?.status).toBe("ready");
    expect(state?.threadTurnStateById[threadId]?.latestTurn?.state).toBe("completed");

    release();
    stop();
    await resetEnvironmentServiceForTests();
  });

  it("keeps healthy environment streams connected when the browser resumes from the background", async () => {
    let visibilityState: DocumentVisibilityState = "visible";
    const documentTarget = new EventTarget();
    const windowTarget = new EventTarget();
    vi.stubGlobal("document", {
      addEventListener: documentTarget.addEventListener.bind(documentTarget),
      removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
      get visibilityState() {
        return visibilityState;
      },
    });
    vi.stubGlobal("window", {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    });

    const { resetEnvironmentServiceForTests, startEnvironmentConnectionService } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    expect(mockConnectionReconnects).toHaveLength(1);

    visibilityState = "hidden";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(mockConnectionReconnects[0]).not.toHaveBeenCalled();

    visibilityState = "visible";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(mockConnectionReconnects[0]).not.toHaveBeenCalled();

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("reconnects stale environment streams when the browser resumes from the background", async () => {
    let visibilityState: DocumentVisibilityState = "visible";
    const documentTarget = new EventTarget();
    const windowTarget = new EventTarget();
    vi.stubGlobal("document", {
      addEventListener: documentTarget.addEventListener.bind(documentTarget),
      removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
      get visibilityState() {
        return visibilityState;
      },
    });
    vi.stubGlobal("window", {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    });
    mockCreateWsRpcClient.mockReturnValue({
      server: {
        getConfig: vi.fn(async () => ({
          environment: {
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote env",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        })),
      },
      isHeartbeatFresh: vi.fn(() => false),
      orchestration: {
        subscribeThread: mockSubscribeThread,
      },
    });

    const { resetEnvironmentServiceForTests, startEnvironmentConnectionService } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    expect(mockConnectionReconnects).toHaveLength(1);

    visibilityState = "hidden";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(mockConnectionReconnects[0]).not.toHaveBeenCalled();

    visibilityState = "visible";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(mockConnectionReconnects[0]).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("evicts closed history at capacity and preserves retained details", async () => {
    const { retainThreadDetailSubscription, startEnvironmentConnectionService } =
      await import("./service");
    const { useStore } = await import("../../store");
    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const otherEnvironmentId = EnvironmentId.make("env-other");
    const retainedThreadId = ThreadId.make("retained-thread");
    const oldestThreadId = ThreadId.make("oldest-thread");
    const oldestDetail = makeThreadDetail({ threadId: oldestThreadId, sessionStatus: "ready" });

    const releaseRetained = retainThreadDetailSubscription(environmentId, retainedThreadId);
    const retainedDetail = makeThreadDetail({ threadId: retainedThreadId, sessionStatus: "ready" });
    mockSubscribeThread.mock.calls[0]![1]({
      kind: "snapshot",
      snapshot: { snapshotSequence: 8, thread: retainedDetail },
    });
    useStore.getState().syncServerThreadDetail(oldestDetail, otherEnvironmentId);

    for (let index = 0; index < 32; index += 1) {
      const threadId = index === 0 ? oldestThreadId : ThreadId.make("cached-thread-" + index);
      const release = retainThreadDetailSubscription(environmentId, threadId);
      mockSubscribeThread.mock.calls[index + 1]![1]({
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 8,
          thread: makeThreadDetail({ threadId, sessionStatus: "ready" }),
        },
      });
      release();
    }

    const state = useStore.getState().environmentStateById;
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);
    expect(state[environmentId]?.threadShellById[oldestThreadId]).toBeDefined();
    expect(state[environmentId]?.messageIdsByThreadId[oldestThreadId]).toBeUndefined();
    expect(state[environmentId]?.messageIdsByThreadId[retainedThreadId]).toEqual([]);
    expect(state[otherEnvironmentId]?.messageIdsByThreadId[oldestThreadId]).toEqual([]);

    releaseRetained();
    stop();
  });

  it("allows a larger idle cache before capacity eviction starts", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");

    for (let index = 0; index < 12; index += 1) {
      const release = retainThreadDetailSubscription(
        environmentId,
        ThreadId.make(`thread-${index + 1}`),
      );
      release();
    }

    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("disposes cached thread detail subscriptions when the environment service resets", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-2");

    const release = retainThreadDetailSubscription(environmentId, threadId);
    release();

    await resetEnvironmentServiceForTests();
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);

    stop();
  });
});
