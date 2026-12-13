// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  ManualFollowUpId,
  MessageId,
  ProjectId,
  PROVIDER_DAEMON_EVENTS_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_RPC_PATH,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderItemId,
  RuntimeItemId,
  RuntimeRequestId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeEventBase,
  type ProviderSession,
} from "@cafecode/contracts";
import { snapshotProviderPipelineDiagnostics } from "@cafecode/shared/providerPipelineDiagnostics";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it, onTestFinished, vi } from "vitest";

import { ServerConfig } from "../src/config.ts";
import { OrchestrationEngineLive } from "../src/orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionLive } from "../src/orchestration/Layers/ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBusLive } from "../src/orchestration/Layers/RuntimeReceiptBus.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionService } from "../src/orchestration/Services/ProviderRuntimeIngestion.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../src/persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../src/project/Services/RepositoryIdentityResolver.ts";
import { makePersistentProviderDaemonEventJournal } from "../src/providerDaemon/EventJournal.ts";
import { handleProviderDaemonEventStream } from "../src/providerDaemon/ProviderDaemonServer.ts";
import {
  readProviderRuntimeIngestionCursor,
  resetProviderRuntimeIngestionCursorForTest,
} from "../src/providerDaemon/ProviderRuntimeIngestionProgress.ts";
import { RemoteProviderServiceLive } from "../src/providerDaemon/RemoteProviderService.ts";
import { ServerSettingsService } from "../src/serverSettings.ts";

// The optional soak keeps the same retention and recovery deadlines while
// holding the consumer offline across ten journal windows.
const OUTPUT_RECORDS = process.env.CAFE_CODE_PROVIDER_FLOOD_SOAK === "1" ? 500_000 : 100_000;
const FIRST_FINISH = OUTPUT_RECORDS / 4;
const SECOND_FINISH = FIRST_FINISH * 3;
const LAST_REPLY = OUTPUT_RECORDS * 0.9;
const RETENTION_CAPACITY = 50_000;
const SQLITE_STALL_MS = 200;
const CREATED_AT = "2026-12-12T00:00:00.000Z";
const PROJECT_ID = ProjectId.make("flood-project");
const PROVIDER = ProviderDriverKind.make("codex");
const INSTANCE = ProviderInstanceId.make("codex");
const MODEL_SELECTION = { instanceId: INSTANCE, model: "gpt-5-codex" };
const TOKEN = "fixture-only-provider-flood-token-0123456789";
const QUEUED_MESSAGE = "Keep this exact queued request for the operator.";

type FixtureThread = ReturnType<typeof fixtureThread>;

function fixtureThread(name: string) {
  return {
    name,
    threadId: ThreadId.make(`flood-${name}`),
    turnId: TurnId.make(`turn-${name}`),
    nativeThreadId: `native-${name}`,
    assistantItem: RuntimeItemId.make(`reply-${name}`),
    commandItem: RuntimeItemId.make(`command-${name}`),
  };
}

const completed = fixtureThread("completed");
const aborted = fixtureThread("aborted");
const approval = fixtureThread("approval");
const input = fixtureThread("input");
const working = fixtureThread("working");
const child = { ...fixtureThread("reviewer"), threadId: working.threadId, turnId: working.turnId };
const threads = [completed, aborted, approval, input, working];
const initialProducers = [...threads, child];
const middleProducers = [aborted, approval, input, working, child];
const finalProducers = [approval, input, working, child];

function eventBase(thread: FixtureThread, id: string): ProviderRuntimeEventBase {
  return {
    eventId: EventId.make(id),
    provider: PROVIDER,
    providerInstanceId: INSTANCE,
    threadId: thread.threadId,
    turnId: thread.turnId,
    createdAt: CREATED_AT,
  };
}

function assistantDelta(
  thread: FixtureThread,
  fragment: string,
  delta: string,
): ProviderRuntimeEvent {
  return {
    ...eventBase(thread, `${thread.name}-${fragment}`),
    type: "content.delta",
    itemId: thread.assistantItem,
    raw: {
      source: "codex.app-server.notification",
      method: "item/agentMessage/delta",
      payload: {
        threadId: thread.nativeThreadId,
        turnId: thread.turnId,
        itemId: thread.assistantItem,
        delta,
      },
    },
    payload: { streamKind: "assistant_text", delta },
  };
}

function assistantCompleted(thread: FixtureThread, text: string): ProviderRuntimeEvent {
  const native = {
    threadId: thread.nativeThreadId,
    turnId: thread.turnId,
    item: { type: "agentMessage", phase: "final_answer", id: thread.assistantItem, text },
  };
  return {
    ...eventBase(thread, `${thread.name}-final`),
    type: "item.completed",
    itemId: thread.assistantItem,
    providerRefs: {
      providerTurnId: thread.turnId,
      providerItemId: ProviderItemId.make(thread.assistantItem),
      ...(thread === child ? { childProviderThreadId: child.nativeThreadId } : {}),
    },
    raw: { source: "codex.app-server.notification", method: "item/completed", payload: native },
    payload: { itemType: "assistant_message", status: "completed", detail: text, data: native },
  };
}

function commandOutput(index: number): ProviderRuntimeEvent {
  // Only genuine active turns can provide output. Keep both unrelated threads
  // and native subagent output interleaved throughout the retained range.
  const producers =
    index < FIRST_FINISH
      ? initialProducers
      : index < SECOND_FINISH
        ? middleProducers
        : finalProducers;
  const thread = producers[index % producers.length]!;
  const delta = `fixture stdout line ${index}\n`;
  return {
    ...eventBase(thread, `output-${index}`),
    type: "content.delta",
    itemId: thread.commandItem,
    providerRefs: {
      providerTurnId: thread.turnId,
      providerItemId: ProviderItemId.make(thread.commandItem),
      ...(thread === child ? { childProviderThreadId: child.nativeThreadId } : {}),
    },
    raw: {
      source: "codex.app-server.notification",
      method: "item/commandExecution/outputDelta",
      payload: {
        threadId: thread.nativeThreadId,
        turnId: thread.turnId,
        itemId: thread.commandItem,
        delta,
      },
    },
    payload: { streamKind: "command_output", delta },
  };
}

const RepositoryIdentityFixture = Layer.succeed(RepositoryIdentityResolver, {
  resolve: () => Effect.succeed(null),
});

/** Opt in with CAFE_CODE_RUN_PROVIDER_FLOOD_E2E=1 and vitest.e2e.config.ts. */
it.skipIf(process.env.CAFE_CODE_RUN_PROVIDER_FLOOD_E2E !== "1")(
  `preserves exact text and turn state on application reconnect across ${OUTPUT_RECORDS} interleaved command records`,
  { timeout: 240_000 },
  async () => {
    const stateParent = path.resolve(import.meta.dirname, "..", "..", "..", ".task-tmp");
    await fs.mkdir(stateParent, { recursive: true });
    const directory = await fs.mkdtemp(path.join(stateParent, "provider-flood-"));
    resetProviderRuntimeIngestionCursorForTest();
    const rpcMethods: string[] = [];
    const replayRequests: number[] = [];
    const transportFailures: unknown[] = [];
    const sessions = new Map<ThreadId, ProviderSession>();
    let currentStream: http.ServerResponse | undefined;
    let reconnectBlocked = false;
    let releaseReconnect: (() => void) | undefined;
    let latestPublishedCursor = 0;
    let serveEvents:
      | ((
          request: http.IncomingMessage,
          response: http.ServerResponse,
          after: number,
        ) => Promise<void>)
      | undefined;
    const server = http.createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        switch (url.pathname) {
          case PROVIDER_DAEMON_EVENTS_PATH: {
            currentStream = response;
            const after = Number(url.searchParams.get("after") ?? 0);
            replayRequests.push(after);
            if (reconnectBlocked)
              await new Promise<void>((resolve) => {
                releaseReconnect = resolve;
              });
            if (serveEvents === undefined) throw new Error("Event journal not initialized");
            await serveEvents(request, response, after);
            break;
          }
          case PROVIDER_DAEMON_HEALTH_PATH:
            // The test holds the reconnect request before headers. Do not let
            // the client's idle probe supersede this deliberate transport pause.
            const eventCursor = reconnectBlocked
              ? readProviderRuntimeIngestionCursor()
              : latestPublishedCursor;
            response.end(JSON.stringify({ eventCursor }));
            break;
          case PROVIDER_DAEMON_RPC_PATH: {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const method: string = JSON.parse(Buffer.concat(chunks).toString("utf8")).method;
            rpcMethods.push(method);
            if (method === "listSessions")
              response.end(JSON.stringify({ ok: true, value: [...sessions.values()] }));
            else response.writeHead(501).end();
            break;
          }
          default:
            response.writeHead(404).end();
        }
      })().catch((cause: unknown) => {
        transportFailures.push(cause);
        response.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No loopback address");

    const persistence = makeSqlitePersistenceLive(path.join(directory, "application.sqlite"));
    const configuration = Layer.effect(
      ServerConfig,
      Effect.map(Effect.service(ServerConfig), (config) => ({
        ...config,
        providerDaemon: {
          httpBaseUrl: `http://127.0.0.1:${address.port}`,
          transport: "tcp" as const,
          token: TOKEN,
        },
      })),
    ).pipe(Layer.provide(ServerConfig.layerTest(directory, directory)));
    const engineLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    );
    const runtime = ManagedRuntime.make(
      ProviderRuntimeIngestionLive.pipe(
        Layer.provideMerge(engineLayer),
        Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
        Layer.provideMerge(RuntimeReceiptBusLive),
        Layer.provideMerge(RemoteProviderServiceLive),
        Layer.provideMerge(persistence),
        Layer.provideMerge(RepositoryIdentityFixture),
        Layer.provideMerge(ServerSettingsService.layerTest({ enableAssistantStreaming: true })),
        Layer.provideMerge(configuration),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const scope = await Effect.runPromise(Scope.make("sequential"));

    onTestFinished(async () => {
      releaseReconnect?.();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      } finally {
        try {
          await runtime.dispose();
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      }
    });

    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    await runtime.runPromise(sql`PRAGMA synchronous = NORMAL`);
    const journal = await runtime.runPromise(
      Scope.provide(
        makePersistentProviderDaemonEventJournal({
          ownerKey: "provider-daemon",
          capacity: RETENTION_CAPACITY,
          startupPruneDelayMs: 0,
        }),
        scope,
      ),
    );
    await runtime.runPromise(journal.startupMaintenance);
    serveEvents = (request, response, after) =>
      handleProviderDaemonEventStream(
        request,
        response,
        journal,
        after,
        runtime.runPromise,
        () => {},
      );
    const publish = async (event: ProviderRuntimeEvent) => {
      const record = await runtime.runPromise(journal.publish(event));
      latestPublishedCursor = record.cursor;
      return record.cursor;
    };
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshots = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const ingestion = await runtime.runPromise(Effect.service(ProviderRuntimeIngestionService));
    const readModel = () => runtime.runPromise(snapshots.getSnapshot());
    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("project-create"),
        projectId: PROJECT_ID,
        title: "Provider flood fixture",
        workspaceRoot: directory,
        defaultModelSelection: MODEL_SELECTION,
        createdAt: CREATED_AT,
      }),
    );
    for (const thread of threads) {
      await runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-${thread.name}`),
          threadId: thread.threadId,
          projectId: PROJECT_ID,
          title: thread.name,
          modelSelection: MODEL_SELECTION,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: CREATED_AT,
        }),
      );
      sessions.set(thread.threadId, {
        provider: PROVIDER,
        providerInstanceId: INSTANCE,
        threadId: thread.threadId,
        activeTurnId: thread.turnId,
        status: "running",
        runtimeMode: "approval-required",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
      });
      await publish({
        ...eventBase(thread, `start-${thread.name}`),
        type: "turn.started",
        payload: {},
      });
    }
    await publish({
      ...eventBase(working, "child-spawned"),
      type: "item.completed",
      payload: {
        itemType: "collab_agent_tool_call",
        data: {
          threadId: working.nativeThreadId,
          item: {
            type: "subAgentActivity",
            kind: "started",
            agentThreadId: child.nativeThreadId,
            agentPath: "/root/reviewer",
          },
        },
      },
    });
    const childAnswer = {
      thread: child,
      prefix: "Child reply ",
      middle: "belongs to its own stream ",
      suffix: "only.\n",
    };
    const answers = [
      { thread: completed, prefix: "Complete ", middle: "with every word ", suffix: "once.\n" },
      {
        thread: aborted,
        prefix: "Before Stop ",
        middle: "all observed words ",
        suffix: "stay.\n",
      },
      childAnswer,
    ];
    for (const fixture of answers)
      await publish(assistantDelta(fixture.thread, "prefix", fixture.prefix));
    const partialCursor = latestPublishedCursor;
    await runtime.runPromise(Scope.provide(ingestion.start(), scope));
    await vi.waitFor(() => expect(readProviderRuntimeIngestionCursor()).toBe(partialCursor), {
      timeout: 8_000,
    });
    for (const { thread, prefix } of answers) {
      const projected = (await readModel()).threads.find((entry) => entry.id === thread.threadId);
      expect(projected?.session).toMatchObject({
        status: "running",
        activeTurnId: thread.turnId,
      });
      expect(projected?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: `assistant:${thread.assistantItem}`,
            text: prefix,
            streaming: true,
          }),
        ]),
      );
    }

    const followUpId = ManualFollowUpId.make("fixture-queued-follow-up");
    const messageId = MessageId.make("fixture-queued-message");
    const reservationCommandId = CommandId.make("reserve-flood-follow-up");
    const dispatch = {
      modelSelection: MODEL_SELECTION,
      titleSeed: "Queued follow-up",
      runtimeMode: "approval-required" as const,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    };
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.manual-follow-up.reserve",
        commandId: reservationCommandId,
        threadId: approval.threadId,
        followUpId,
        messageId,
        dispatch,
        createdAt: CREATED_AT,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.manual-follow-up.enqueue",
        commandId: CommandId.make("enqueue-flood-follow-up"),
        threadId: approval.threadId,
        followUpId,
        reservationCommandId,
        dispatch,
        createdAt: CREATED_AT,
        message: { messageId, role: "user", text: QUEUED_MESSAGE, attachments: [] },
      }),
    );

    reconnectBlocked = true;
    currentStream?.destroy();
    const rssBefore = process.memoryUsage.rss();
    const publishStartedAt = performance.now();
    let peakReadMs = 0;
    let peakRss = rssBefore;
    const checkResponsive = async () => {
      const start = performance.now();
      const projection = await runtime.runPromise(snapshots.getCommandReadModel());
      peakReadMs = Math.max(peakReadMs, performance.now() - start);
      peakRss = Math.max(peakRss, process.memoryUsage.rss());
      expect(projection.threads).toHaveLength(threads.length);
    };
    for (let index = 0; index < OUTPUT_RECORDS; index += 500) {
      // The production journal still encodes, inserts, deduplicates, and prunes
      // each event. Batching commits keeps fsync throughput out of the test.
      // Do not hold the writer lock for all 500 synthetic publishes. The
      // actual producer commits each publish separately.
      for (let batch = 0; batch < 500; batch += 100) {
        const writing = runtime.runPromise(
          sql.withTransaction(
            Effect.gen(function* () {
              for (let offset = batch; offset < batch + 100; offset += 1) {
                yield* journal.publish(commandOutput(index + offset));
              }
            }),
          ),
        );
        if (index % 5_000 === 0) await Promise.all([writing, checkResponsive()]);
        else await writing;
      }
      if (index === 5_000) {
        for (const fixture of answers)
          await publish(assistantDelta(fixture.thread, "middle", fixture.middle));
        await publish({
          ...eventBase(approval, "fixture-approval-opened"),
          type: "request.opened",
          requestId: RuntimeRequestId.make("fixture-approval"),
          payload: { requestType: "command_execution_approval", detail: "fixture command" },
        });
        await publish({
          ...eventBase(input, "fixture-input-opened"),
          type: "user-input.requested",
          requestId: RuntimeRequestId.make("fixture-input"),
          payload: {
            questions: [
              {
                id: "ack",
                header: "Confirm",
                question: "Continue?",
                options: [{ label: "Yes", description: "Proceed" }],
              },
            ],
          },
        });
      }
      for (const { thread, prefix, middle, suffix } of answers) {
        const boundary =
          thread === completed ? FIRST_FINISH : thread === aborted ? SECOND_FINISH : LAST_REPLY;
        if (index + 500 !== boundary) continue;
        await publish(assistantDelta(thread, "suffix", suffix));
        await publish(assistantCompleted(thread, prefix + middle + suffix));
        if (thread === completed) {
          await publish({
            ...eventBase(thread, `finish-${thread.name}`),
            type: "turn.completed",
            payload: { state: "completed" },
          });
          sessions.delete(thread.threadId);
        } else if (thread === aborted) {
          await publish({
            ...eventBase(thread, `finish-${thread.name}`),
            type: "turn.aborted",
            payload: { reason: "Operator stopped the fixture turn." },
          });
          sessions.delete(thread.threadId);
        }
      }
      await yieldToEventLoop();
    }
    const endCursor = await publish({
      ...eventBase(input, "end-of-flood"),
      type: "thread.metadata.updated",
      payload: {},
    });
    const publishMs = performance.now() - publishStartedAt;
    const retained = await runtime.runPromise(journal.snapshot);
    expect(retained.eventCursor - partialCursor).toBeGreaterThan(RETENTION_CAPACITY * 2);
    expect(readProviderRuntimeIngestionCursor()).toBe(partialCursor);
    await vi.waitFor(() => expect(replayRequests).toHaveLength(2), { timeout: 8_000 });
    expect(replayRequests[1]).toBeLessThanOrEqual(partialCursor);

    const sqliteHeld = await Effect.runPromise(Deferred.make<void>());
    const blockedRead = runtime.runPromise(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* Deferred.succeed(sqliteHeld, undefined);
          yield* Effect.sleep(SQLITE_STALL_MS);
        }),
      ),
    );
    await Promise.race([runtime.runPromise(Deferred.await(sqliteHeld)), blockedRead]);
    const reconnectAt = performance.now();
    reconnectBlocked = false;
    releaseReconnect?.();
    await Promise.all([blockedRead, checkResponsive()]);
    await vi.waitFor(
      async () => {
        await checkResponsive();
        expect(readProviderRuntimeIngestionCursor()).toBeGreaterThanOrEqual(endCursor);
      },
      { timeout: 90_000, interval: 300 },
    );
    const recoveryMs = performance.now() - reconnectAt;
    const rssGrowth = peakRss - rssBefore;
    const recovered = await readModel();
    expect(
      recovered.threads
        .flatMap((thread) =>
          thread.messages
            .filter((message) => message.role === "assistant")
            .map((message) => message.id),
        )
        .toSorted(),
    ).toEqual(answers.map(({ thread }) => `assistant:${thread.assistantItem}`).toSorted());
    for (const { thread, prefix, middle, suffix } of answers) {
      const projected = recovered.threads.find((entry) => entry.id === thread.threadId);
      const messages = projected?.messages.filter(
        (message) => message.id === `assistant:${thread.assistantItem}`,
      );
      expect(messages, `exact completed text for ${thread.name}`).toMatchObject([
        { text: prefix + middle + suffix, streaming: false, turnId: thread.turnId },
      ]);
    }
    expect(recovered.threads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: completed.threadId,
          session: expect.objectContaining({ status: "ready", activeTurnId: null }),
        }),
        expect.objectContaining({
          id: aborted.threadId,
          session: expect.objectContaining({ status: "interrupted", activeTurnId: null }),
        }),
        expect.objectContaining({
          id: approval.threadId,
          session: expect.objectContaining({ status: "running", activeTurnId: approval.turnId }),
          manualFollowUps: [
            expect.objectContaining({
              id: followUpId,
              status: "queued",
              message: expect.objectContaining({ text: QUEUED_MESSAGE }),
            }),
          ],
          activities: expect.arrayContaining([
            expect.objectContaining({
              id: "fixture-approval-opened",
              kind: "approval.requested",
            }),
          ]),
        }),
        expect.objectContaining({
          id: input.threadId,
          session: expect.objectContaining({ status: "running", activeTurnId: input.turnId }),
          activities: expect.arrayContaining([
            expect.objectContaining({ id: "fixture-input-opened", kind: "user-input.requested" }),
          ]),
        }),
        expect.objectContaining({
          id: working.threadId,
          session: expect.objectContaining({ status: "running", activeTurnId: working.turnId }),
        }),
      ]),
    );
    const agent = await runtime.runPromise(
      snapshots.getThreadAgentConversations({
        projectId: PROJECT_ID,
        threadId: child.threadId,
        child: { provider: "codex", id: child.nativeThreadId, activityId: "child-spawned" },
      }),
    );
    expect(agent).toMatchObject({
      kind: "detail",
      entries: [
        {
          kind: "reply",
          text: (childAnswer.prefix + childAnswer.middle + childAnswer.suffix).trim(),
        },
      ],
    });

    const events = Array.from(await runtime.runPromise(Stream.runCollect(engine.readEvents(0))));
    for (const { thread, prefix, middle, suffix } of answers) {
      const completions = events.filter(
        (event) =>
          event.type === "thread.message-sent" &&
          event.payload.messageId === `assistant:${thread.assistantItem}` &&
          !event.payload.streaming,
      );
      expect(completions).toMatchObject([{ payload: { text: prefix + middle + suffix } }]);
    }
    const outboundActions = new Set([
      "thread.turn-start-requested",
      "thread.turn-steer-requested",
      "thread.turn-interrupt-requested",
      "thread.approval-response-requested",
      "thread.user-input-response-requested",
      "thread.checkpoint-revert-requested",
      "thread.session-stop-requested",
      "thread.manual-follow-up-activated",
    ]);
    expect(events.filter(({ type }) => outboundActions.has(type))).toEqual([]);
    expect(rpcMethods.filter((method) => method !== "listSessions")).toEqual([]);
    expect(transportFailures).toEqual([]);
    const { skippedReplayOutputCount } = snapshotProviderPipelineDiagnostics().daemonStream;
    expect(skippedReplayOutputCount).toBeGreaterThan(40_000);
    expect(peakReadMs).toBeLessThan(2_000);
    expect(rssGrowth).toBeLessThan(384 * 1024 * 1024);
    console.info("Provider flood fixture passed its recovery assertions", {
      commandRecords: OUTPUT_RECORDS,
      retainedRecords: retained.retainedEventCount,
      skippedReplayOutputCount,
      oldestRetainedCursor: retained.oldestCursor,
      lagAtReconnect: endCursor - partialCursor,
      publishRecordsPerSecond: Math.round((OUTPUT_RECORDS * 1000) / publishMs),
      peakSnapshotMs: Math.round(peakReadMs),
      recoveryMs: Math.round(recoveryMs),
      rssGrowthMiB: Math.round(rssGrowth / (1024 * 1024)),
    });
  },
);
