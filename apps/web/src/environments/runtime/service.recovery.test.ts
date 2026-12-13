import { Buffer } from "node:buffer";

import { scopeThreadRef } from "@cafecode/client-runtime";
import {
  DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
  DEFAULT_THREAD_AUTO_NUDGE_SUMMARY,
  EnvironmentId,
  EventId,
  ManualFollowUpId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationThreadDetailSnapshot,
  ProjectId,
  ProviderInstanceId,
  THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationShellStreamItem,
  type OrchestrationThread,
  type OrchestrationThreadStreamItem,
} from "@cafecode/contracts";
import { QueryClient } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { afterEach, expect, it, vi } from "vitest";

import { resetWsConnectionStateForTests } from "../../rpc/wsConnectionState";
import { derivePendingApprovals, derivePendingUserInputs, derivePhase } from "../../session-logic";
import { selectSidebarThreadSummaryByRef, selectThreadByRef, useStore } from "../../store";
import {
  resetEnvironmentServiceForTests,
  retainThreadDetailSubscription,
  startEnvironmentConnectionService,
} from "./service";

vi.mock("../primary", () => ({
  getPrimaryKnownEnvironment: () => ({
    id: "renderer-recovery",
    label: "Synthetic renderer recovery",
    source: "window-origin",
    target: { httpBaseUrl: "http://recovery.test", wsBaseUrl: "ws://recovery.test" },
    environmentId: EnvironmentId.make("renderer-recovery"),
  }),
}));

type RequestFrame = {
  readonly id: string;
  readonly tag: string;
  readonly payload: { readonly threadId?: string };
};

const sockets: TestSocket[] = [];

class TestSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState = TestSocket.CONNECTING;
  readonly requests: RequestFrame[] = [];

  constructor() {
    super();
    sockets.push(this);
  }

  open() {
    this.readyState = TestSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  close(code = 1000, reason = "") {
    if (this.readyState === TestSocket.CLOSED) return;
    this.readyState = TestSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }

  send(data: string) {
    const frame = JSON.parse(data) as { _tag: string } & RequestFrame;
    if (frame._tag === "Request") this.requests.push(frame);
    if (frame._tag === "Ping") queueMicrotask(() => this.receive({ _tag: "Pong" }));
  }

  shell(value: OrchestrationShellStreamItem) {
    this.chunk(ORCHESTRATION_WS_METHODS.subscribeShell, value);
  }

  detail(threadId: ThreadId, value: OrchestrationThreadStreamItem) {
    this.chunk(ORCHESTRATION_WS_METHODS.subscribeThread, value, threadId);
  }

  private chunk(tag: string, value: unknown, threadId?: ThreadId) {
    const request = this.requests.find(
      (entry) => entry.tag === tag && entry.payload.threadId === threadId,
    );
    if (!request) throw new Error("Expected a request for the projection stream");
    this.receive({ _tag: "Chunk", requestId: request.id, values: [value] });
  }

  private receive(frame: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
}

const environmentId = EnvironmentId.make("renderer-recovery");
const recoveredId = ThreadId.make("answer-to-recover");
const workingId = ThreadId.make("active-subagent");
const answerId = MessageId.make("assistant:recovery-response");
const now = "2026-10-01T12:00:00.000Z";
const finishedAt = "2026-10-01T12:00:02.000Z";

function runningThread(id: ThreadId): OrchestrationThread {
  const turnId = TurnId.make(id + "-turn");
  const providerInstanceId = ProviderInstanceId.make("original-codex-instance");
  return {
    id,
    title: id,
    projectId: ProjectId.make("renderer-project"),
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId,
      state: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      assistantMessageId: null,
    },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    autoNudge: DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
    manualFollowUps: [],
    messages: [],
    activities: [],
    proposedPlans: [],
    checkpoints: [],
    session: {
      threadId: id,
      status: "running",
      providerName: "codex",
      providerInstanceId,
      runtimeMode: "approval-required",
      activeTurnId: turnId,
      lastError: null,
      updatedAt: now,
    },
  };
}

function shell(
  snapshotSequence: number,
  ...threads: OrchestrationThread[]
): OrchestrationShellStreamItem {
  return {
    kind: "snapshot",
    snapshot: {
      snapshotSequence,
      projects: [],
      updatedAt: threads[0]!.updatedAt,
      threads: threads.map(
        ({
          messages: _messages,
          activities,
          proposedPlans: _proposedPlans,
          checkpoints: _checkpoints,
          manualFollowUps,
          autoNudge: _autoNudge,
          ...thread
        }) => ({
          ...thread,
          autoNudge: DEFAULT_THREAD_AUTO_NUDGE_SUMMARY,
          latestUserMessageAt: null,
          hasPendingApprovals: activities.some(
            (activity) => activity.kind === "approval.requested",
          ),
          hasPendingUserInput: activities.some(
            (activity) => activity.kind === "user-input.requested",
          ),
          hasActionableProposedPlan: false,
          manualFollowUpCount: manualFollowUps.length,
        }),
      ),
    },
  };
}

function workingMessageEvent(sequence: number, turnId: TurnId): OrchestrationEvent {
  return {
    sequence,
    eventId: EventId.make("live-working-stream-" + sequence),
    aggregateKind: "thread",
    aggregateId: workingId,
    occurredAt: finishedAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.message-sent",
    payload: {
      threadId: workingId,
      messageId: MessageId.make("assistant:working-response"),
      role: "assistant",
      text: "Subagent continues.",
      turnId,
      streaming: true,
      createdAt: finishedAt,
      updatedAt: finishedAt,
    },
  };
}

const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(OrchestrationThreadDetailSnapshot));

async function chunkedSnapshot(snapshotSequence: number, thread: OrchestrationThread) {
  const bytes = Buffer.from(encodeSnapshot({ snapshotSequence, thread }), "utf8");
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  const sha256 = Buffer.from(digest).toString("hex");
  const chunkCount = Math.ceil(bytes.length / THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES);
  return Array.from({ length: chunkCount }, (_, chunkIndex) => {
    const start = chunkIndex * THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES;
    return {
      kind: "snapshot-chunk" as const,
      snapshotSequence,
      sha256,
      chunkIndex,
      chunkCount,
      encodedBytes: bytes.length,
      data: bytes
        .subarray(start, start + THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES)
        .toString("base64"),
    };
  });
}

async function openSocket(index: number) {
  await vi.waitFor(() => expect(sockets[index]).toBeDefined(), { timeout: 4_000 });
  const socket = sockets[index]!;
  socket.open();
  await vi.waitFor(
    () => {
      expect(socket.requests.map(({ tag }) => tag)).toContain(
        ORCHESTRATION_WS_METHODS.subscribeShell,
      );
      expect(
        socket.requests
          .filter(({ tag }) => tag === ORCHESTRATION_WS_METHODS.subscribeThread)
          .map(({ payload }) => payload.threadId),
      ).toEqual(expect.arrayContaining([recoveredId, workingId]));
    },
    { timeout: 4_000 },
  );
  return socket;
}

function readThread(threadId: ThreadId) {
  const thread = selectThreadByRef(useStore.getState(), scopeThreadRef(environmentId, threadId));
  expect(thread).toBeDefined();
  return thread!;
}

afterEach(async () => {
  await resetEnvironmentServiceForTests();
  useStore.setState({ activeEnvironmentId: null, environmentStateById: {} });
  resetWsConnectionStateForTests();
  sockets.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("restores an exact assistant answer and concurrent work after the renderer socket drops", async () => {
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { location: { origin: "http://recovery.test" } }),
  );
  vi.stubGlobal("WebSocket", TestSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ token: "synthetic-test-token" })),
  );

  const truncatedText = "One observation.\n\nLast observation.";
  const exactText =
    "One observation.\n\nMissing middle with \u{1F9EA} and  spacing.\n\nLast observation.";
  const recovered = runningThread(recoveredId);
  const working = runningThread(workingId);
  const partial = {
    id: answerId,
    role: "assistant",
    text: truncatedText,
    turnId: recovered.latestTurn!.turnId,
    streaming: true,
    createdAt: now,
    updatedAt: now,
  } as const;
  const staleDetail = { ...recovered, messages: [partial] };
  const final = { ...partial, text: exactText, streaming: false, updatedAt: finishedAt };
  const recoveredDetail: OrchestrationThread = {
    ...recovered,
    messages: [final],
    updatedAt: finishedAt,
    latestTurn: {
      ...recovered.latestTurn!,
      state: "completed",
      completedAt: finishedAt,
      assistantMessageId: answerId,
    },
    session: { ...recovered.session!, status: "ready", activeTurnId: null, updatedAt: finishedAt },
  };
  const activeTurnId = working.latestTurn!.turnId;
  const activeDetail: OrchestrationThread = {
    ...working,
    activities: [
      {
        id: EventId.make("approval-event"),
        kind: "approval.requested",
        tone: "info",
        summary: "Subagent requested approval",
        turnId: activeTurnId,
        createdAt: now,
        payload: { requestId: "approval-live", requestKind: "command" },
      },
      {
        id: EventId.make("input-event"),
        kind: "user-input.requested",
        tone: "info",
        summary: "Subagent requested input",
        turnId: activeTurnId,
        createdAt: now,
        payload: {
          requestId: "input-live",
          questions: [
            {
              id: "choice",
              header: "Choice",
              question: "Which way?",
              options: [{ label: "Proceed", description: "Keep working" }],
            },
          ],
        },
      },
    ],
    manualFollowUps: [
      {
        id: ManualFollowUpId.make("follow-up-live"),
        status: "queued",
        message: {
          messageId: MessageId.make("follow-up-message"),
          role: "user",
          text: "Continue with the pending work",
          attachments: [],
        },
        dispatch: {
          titleSeed: "Continue",
          modelSelection: working.modelSelection,
          runtimeMode: working.runtimeMode,
          interactionMode: working.interactionMode,
        },
        enqueuedAt: now,
        activatedAt: null,
        activationCommandId: null,
      },
    ],
  };

  // Model a renderer returning after the server has advanced beyond retention.
  const recoveredSequence = 100_005;
  const oldChunks = await chunkedSnapshot(4, {
    ...staleDetail,
    title: "Obsolete pending snapshot",
  });
  const newChunks = await chunkedSnapshot(recoveredSequence, recoveredDetail);

  startEnvironmentConnectionService(new QueryClient());
  retainThreadDetailSubscription(environmentId, recoveredId);
  retainThreadDetailSubscription(environmentId, workingId);

  const first = await openSocket(0);
  first.shell(shell(1, recovered, activeDetail));
  first.detail(recoveredId, {
    kind: "snapshot",
    snapshot: { snapshotSequence: 1, thread: staleDetail },
  });
  first.detail(workingId, {
    kind: "snapshot",
    snapshot: { snapshotSequence: 1, thread: activeDetail },
  });
  await vi.waitFor(() => {
    const thread = readThread(recoveredId);
    expect(thread.messages).toMatchObject([{ id: answerId, text: truncatedText, streaming: true }]);
    expect(derivePhase(thread.session)).toBe("running");
    const active = readThread(workingId);
    expect(derivePendingApprovals(active.activities)).toMatchObject([
      { requestId: "approval-live" },
    ]);
    expect(derivePendingUserInputs(active.activities)).toMatchObject([{ requestId: "input-live" }]);
  });

  let resolveDigest!: (digest: ArrayBuffer) => void;
  const delayedDigest = new Promise<ArrayBuffer>((resolve) => {
    resolveDigest = resolve;
  });
  const digest = vi.spyOn(crypto.subtle, "digest").mockReturnValueOnce(delayedDigest);
  for (const chunk of oldChunks) first.detail(recoveredId, chunk);
  await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce());

  first.close(1012, "Synthetic dropped transport");
  const second = await openSocket(1);
  second.shell(shell(recoveredSequence, recoveredDetail, activeDetail));
  second.detail(workingId, {
    kind: "snapshot",
    snapshot: { snapshotSequence: recoveredSequence, thread: activeDetail },
  });
  await vi.waitFor(() => {
    expect(derivePhase(readThread(recoveredId).session)).toBe("ready");
    const activeSummary = selectSidebarThreadSummaryByRef(
      useStore.getState(),
      scopeThreadRef(environmentId, workingId),
    );
    expect(activeSummary).toMatchObject({
      hasPendingApprovals: true,
      hasPendingUserInput: true,
    });
  });

  // Let the old socket's asynchronous verification finish before the new
  // detail snapshot arrives. It must not restore the obsolete running state.
  resolveDigest(Uint8Array.from(Buffer.from(oldChunks[0]!.sha256, "hex")).buffer);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect.soft(readThread(recoveredId).title).toBe(recoveredId);
  expect.soft(derivePhase(readThread(recoveredId).session)).toBe("ready");

  for (const chunk of newChunks) second.detail(recoveredId, chunk);
  await vi.waitFor(() => {
    expect(readThread(recoveredId).messages).toMatchObject([
      { id: answerId, text: exactText, streaming: false },
    ]);
  });

  const progress = workingMessageEvent(recoveredSequence + 1, activeTurnId);
  second.detail(workingId, { kind: "event", event: progress });
  second.detail(workingId, { kind: "event", event: progress });
  await vi.waitFor(() => {
    expect(readThread(workingId).messages).toMatchObject([
      { text: "Subagent continues.", turnId: activeTurnId, streaming: true },
    ]);
  });

  const finished = readThread(recoveredId);
  expect(finished.latestTurn).toMatchObject({ state: "completed", assistantMessageId: answerId });
  expect(derivePhase(finished.session)).toBe("ready");
  const active = readThread(workingId);
  expect(derivePhase(active.session)).toBe("running");
  expect(active.session).toMatchObject({
    activeTurnId,
    provider: "codex",
    providerInstanceId: working.modelSelection.instanceId,
  });
  expect(active.runtimeMode).toBe("approval-required");
  expect(active.modelSelection.instanceId).toBe(working.modelSelection.instanceId);
  expect(active.latestTurn?.turnId).toBe(activeTurnId);
  expect(derivePendingApprovals(active.activities)).toMatchObject([{ requestId: "approval-live" }]);
  expect(derivePendingUserInputs(active.activities)).toMatchObject([{ requestId: "input-live" }]);
  expect(active.manualFollowUps).toMatchObject([
    {
      id: "follow-up-live",
      status: "queued",
      message: { text: "Continue with the pending work" },
    },
  ]);
  expect(sockets.flatMap(({ requests }) => requests).map(({ tag }) => tag)).not.toContain(
    ORCHESTRATION_WS_METHODS.dispatchCommand,
  );
});
