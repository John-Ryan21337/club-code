import {
  CheckpointRef,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  type ProviderSession,
  RuntimeItemId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "../config.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { makeProviderReplayRecovery } from "./providerReplayRecovery.ts";
import { OrchestrationLayerLive } from "./runtimeLayer.ts";

const PROJECT = ProjectId.make("replay-recovery-project");
const PROVIDER = ProviderDriverKind.make("codex");
const INSTANCE = ProviderInstanceId.make("codex-recovery");
const STARTED = "2026-01-01T00:00:00.000Z";
const STREAMED = "2026-01-01T00:00:01.000Z";
const FINAL = "2026-01-01T00:00:02.000Z";
const COMPLETED = "2026-01-01T00:00:03.000Z";
const MODEL = { instanceId: INSTANCE, model: "gpt-5-codex" };
const FRAGMENT = "  first\nlast  ";
const EXACT = "  first\nmissing 😀 span\nlast  ";
const encode = Schema.encodeSync(Schema.fromJsonString(ProviderRuntimeEvent));

function testLayer(readSessions: () => ReadonlyArray<ProviderSession> = () => []) {
  return Layer.mergeAll(
    OrchestrationLayerLive,
    ProjectionThreadMessageRepositoryLive,
    Layer.mock(ProviderService)({
      listSessionsInventory: () =>
        Effect.sync(() => ({ available: true, sessions: readSessions() })),
    }),
  ).pipe(
    Layer.provideMerge(RepositoryIdentityResolverLive),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "replay-recovery-" })),
    Layer.provideMerge(NodeServices.layer),
  );
}

const makeHarness = Effect.gen(function* () {
  const recovery = yield* makeProviderReplayRecovery;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("seed-project"),
    projectId: PROJECT,
    title: "Recovery Project",
    workspaceRoot: config.baseDir,
    defaultModelSelection: MODEL,
    createdAt: STARTED,
  });

  const appendRetained = (
    owner: "provider-daemon" | "provider-supervisor",
    event: ProviderRuntimeEvent,
  ) =>
    sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
        VALUES (${owner}, ${event.createdAt}, ${encode(event)})`;

  const seed = Effect.fnUntraced(function* (
    name: string,
    options?: {
      readonly fragment?: string;
      readonly finalText?: string;
      readonly completed?: boolean;
      readonly approval?: boolean;
    },
  ) {
    const threadId = ThreadId.make(name);
    const turnId = TurnId.make(`${name}-turn`);
    const itemId = RuntimeItemId.make(`${name}-answer`);
    const messageId = MessageId.make(`assistant:${itemId}`);
    const commandId = (action: string) => CommandId.make(`${name}-${action}`);
    yield* engine.dispatch({
      type: "thread.create",
      commandId: commandId("create"),
      threadId,
      projectId: PROJECT,
      title: name,
      modelSelection: MODEL,
      interactionMode: "default",
      runtimeMode: "approval-required",
      branch: null,
      worktreePath: null,
      createdAt: STARTED,
    });
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: commandId("request"),
      threadId,
      message: {
        messageId: MessageId.make(`${name}-user`),
        role: "user",
        text: "synthetic historical request",
        attachments: [],
      },
      modelSelection: MODEL,
      interactionMode: "default",
      runtimeMode: "approval-required",
      createdAt: STARTED,
    });
    const session = {
      threadId,
      providerName: PROVIDER,
      providerInstanceId: INSTANCE,
      runtimeMode: "approval-required" as const,
      lastError: null,
    };
    yield* engine.dispatch({
      type: "thread.session.set",
      commandId: commandId("running"),
      threadId,
      session: { ...session, activeTurnId: turnId, status: "running", updatedAt: STARTED },
      createdAt: STARTED,
    });
    if (options?.fragment !== undefined) {
      yield* engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: commandId("delta"),
        threadId,
        turnId,
        messageId,
        delta: options.fragment,
        createdAt: STREAMED,
      });
    }
    if (options?.completed) {
      yield* engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: commandId("checkpoint"),
        threadId,
        turnId,
        completedAt: COMPLETED,
        checkpointRef: CheckpointRef.make(`${name}-checkpoint`),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt: COMPLETED,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: commandId("ready"),
        threadId,
        session: { ...session, activeTurnId: null, status: "ready", updatedAt: COMPLETED },
        createdAt: COMPLETED,
      });
    }
    if (options?.approval) {
      yield* engine.dispatch({
        type: "thread.activity.append",
        commandId: commandId("approval"),
        threadId,
        activity: {
          id: EventId.make(`${name}-approval`),
          tone: "approval",
          kind: "approval.requested",
          summary: "Permission requested",
          payload: { requestId: `${name}-request` },
          turnId,
          createdAt: STREAMED,
        },
        createdAt: STREAMED,
      });
    }

    const binding = { threadId, turnId, provider: PROVIDER, providerInstanceId: INSTANCE };
    const finalText = options?.finalText ?? EXACT;
    const native = {
      threadId: `native-${name}`,
      turnId,
      item: { id: itemId, phase: "final_answer", type: "agentMessage", text: finalText },
    };
    const answer: ProviderRuntimeEvent = {
      ...binding,
      type: "item.completed",
      eventId: EventId.make(`${name}-answer-completion`),
      itemId,
      createdAt: FINAL,
      raw: { source: "codex.app-server.notification", method: "item/completed", payload: native },
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: finalText,
        data: native,
      },
    };
    yield* appendRetained("provider-supervisor", answer);
    yield* appendRetained("provider-daemon", answer);
    yield* appendRetained("provider-supervisor", {
      ...binding,
      type: "turn.completed",
      eventId: EventId.make(`${name}-terminal`),
      createdAt: COMPLETED,
      payload: { state: "completed" },
    });
    return {
      threadId,
      turnId,
      messageId,
      read: snapshots.getThreadDetailById(threadId).pipe(Effect.map(Option.getOrThrow)),
      readShell: snapshots.getThreadShellById(threadId).pipe(Effect.map(Option.getOrThrow)),
    };
  });

  const sweep = recovery.collectTargets.pipe(
    Effect.flatMap((targets) => recovery.repairTargets(targets, false)),
  );
  return { seed, sweep, diagnostics: engine.diagnosticsSnapshot };
});

describe("historical retained provider recovery", () => {
  it("repairs internal gaps and missing answers once and settles the stale running turn", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const fragmented = yield* harness.seed("fragmented", { fragment: FRAGMENT });
        const absent = yield* harness.seed("absent", { completed: true });
        expect((yield* fragmented.read).latestTurn?.state).toBe("running");
        expect((yield* absent.read).latestTurn?.state).toBe("completed");

        yield* harness.sweep;
        for (const fixture of [fragmented, absent]) {
          const thread = yield* fixture.read;
          expect(thread.messages.filter((message) => message.role === "assistant")).toEqual([
            expect.objectContaining({ id: fixture.messageId, text: EXACT, streaming: false }),
          ]);
          expect(thread.session).toMatchObject({ status: "ready", activeTurnId: null });
          expect(thread.latestTurn).toMatchObject({ turnId: fixture.turnId, state: "completed" });
        }
        const recovered = yield* harness.diagnostics;
        yield* harness.sweep;
        expect((yield* harness.diagnostics).commandReadModelSequence).toBe(
          recovered.commandReadModelSequence,
        );
      }).pipe(Effect.provide(testLayer())),
    );
  });

  it("keeps a deferred request open, then restores from isolated projection evidence alone", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const deferred = yield* harness.seed("deferred", { fragment: FRAGMENT });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO provider_projection_failures(cursor,owner_key,event_json)
        SELECT cursor, 'provider-projection-failure',event_json FROM provider_daemon_events WHERE owner_key='provider-supervisor'`;
        yield* sql`DELETE FROM provider_daemon_events`;
        yield* sql`INSERT INTO provider_pending_activities(command_id,thread_id,command_json)
        VALUES ('waiting',${deferred.threadId},'{}')`;
        yield* harness.sweep;
        expect((yield* deferred.read).session?.status).toBe("running");
        yield* sql`DELETE FROM provider_pending_activities WHERE command_id='waiting'`;
        yield* harness.sweep;
        const restored = yield* deferred.read;
        expect(restored.session?.status).toBe("ready");
        expect(restored.messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([
          EXACT,
        ]);
        const settled = yield* harness.diagnostics;
        yield* harness.sweep;
        expect((yield* harness.diagnostics).commandReadModelSequence).toBe(
          settled.commandReadModelSequence,
        );
      }).pipe(Effect.provide(testLayer())),
    );
  });

  it("preserves a pending approval and vetoes a live successor even with exact evidence", async () => {
    const sessions: ProviderSession[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const waiting = yield* harness.seed("waiting", { fragment: FRAGMENT, approval: true });
        const live = yield* harness.seed("live", { fragment: FRAGMENT });
        sessions.push({
          provider: PROVIDER,
          providerInstanceId: INSTANCE,
          threadId: live.threadId,
          activeTurnId: TurnId.make("live-successor"),
          status: "running",
          runtimeMode: "approval-required",
          createdAt: STARTED,
          updatedAt: COMPLETED,
        });
        expect((yield* waiting.readShell).hasPendingApprovals).toBe(true);
        const before = yield* harness.diagnostics;
        yield* harness.sweep;
        for (const fixture of [waiting, live]) {
          const thread = yield* fixture.read;
          expect(thread.session).toMatchObject({ status: "running", activeTurnId: fixture.turnId });
          expect(thread.messages.find((message) => message.id === fixture.messageId)?.text).toBe(
            FRAGMENT,
          );
        }
        expect((yield* waiting.readShell).hasPendingApprovals).toBe(true);
        expect((yield* harness.diagnostics).commandReadModelSequence).toBe(
          before.commandReadModelSequence,
        );
      }).pipe(Effect.provide(testLayer(() => sessions))),
    );
  });

  it("restores the exact answer before settling a terminal with oversized legacy envelopes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const finalText = `  first\n${"missing ".repeat(50 * 1024)}\nlast  `;
        const fixture = yield* harness.seed("large-inherited-answer", {
          fragment: FRAGMENT,
          finalText,
        });
        const sql = yield* SqlClient.SqlClient;
        const before = yield* sql<{ bytes: number }>`
          SELECT octet_length(event_json) AS bytes FROM provider_daemon_events
          WHERE event_json LIKE '%large-inherited-answer-answer-completion%'
          ORDER BY owner_key`;
        expect(before).toHaveLength(2);
        expect(before.every(({ bytes }) => bytes > 1024 * 1024)).toBe(true);

        yield* harness.sweep;
        const thread = yield* fixture.read;
        const message = thread.messages.find((entry) => entry.id === fixture.messageId);
        expect(message?.text.length).toBe(finalText.length);
        expect(message?.text === finalText).toBe(true);
        expect(message?.streaming).toBe(false);
        expect(thread.latestTurn).toMatchObject({ turnId: fixture.turnId, state: "completed" });
        expect(
          yield* sql<{ bytes: number }>`
          SELECT octet_length(event_json) AS bytes FROM provider_daemon_events
          WHERE event_json LIKE '%large-inherited-answer-answer-completion%'
          ORDER BY owner_key`,
        ).toEqual(before);
      }).pipe(Effect.provide(testLayer())),
    );
  });
});
