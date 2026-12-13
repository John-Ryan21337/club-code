import {
  EventId,
  type OrchestrationCommand,
  OrchestrationThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  type ProviderSession,
  RuntimeItemId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { makeProviderReplayRecovery } from "./providerReplayRecovery.ts";

const STARTED_AT = "2026-12-12T00:00:00.000Z";
const COMPLETED_AT = "2026-12-12T00:01:00.000Z";
const PROVIDER = ProviderDriverKind.make("codex");
const INSTANCE = ProviderInstanceId.make("test-codex");
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(ProviderRuntimeEvent));
const decodeShell = Schema.decodeUnknownSync(OrchestrationThreadShell);

function runningThread(id: string, updatedAt = STARTED_AT) {
  const turnId = TurnId.make(`${id}-turn`);
  return decodeShell({
    id: ThreadId.make(id),
    projectId: "test-project",
    title: id,
    modelSelection: { instanceId: INSTANCE, model: "test-model" },
    runtimeMode: "full-access",
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId,
      state: "running",
      requestedAt: STARTED_AT,
      startedAt: STARTED_AT,
      completedAt: null,
      assistantMessageId: null,
    },
    createdAt: STARTED_AT,
    updatedAt,
    session: {
      threadId: id,
      status: "running",
      providerName: "codex",
      providerInstanceId: INSTANCE,
      activeTurnId: turnId,
      lastError: null,
      updatedAt,
    },
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  });
}

function completion(thread: OrchestrationThreadShell) {
  return encodeEvent({
    type: "turn.completed",
    eventId: EventId.make(`completion-${thread.id}`),
    threadId: thread.id,
    turnId: thread.latestTurn!.turnId,
    provider: PROVIDER,
    providerInstanceId: INSTANCE,
    createdAt: COMPLETED_AT,
    payload: { state: "completed" },
  });
}

function fixture(threads: ReadonlyArray<OrchestrationThreadShell>) {
  let gap = false;
  let sessions: ReadonlyArray<ProviderSession> = [];
  let shellReads = 0;
  let inventoryReads = 0;
  const commands: OrchestrationCommand[] = [];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const layer = Layer.mergeAll(
    SqlitePersistenceMemory,
    Layer.mock(ProjectionSnapshotQuery)({
      getShellSnapshot: () =>
        Effect.sync(() => {
          shellReads++;
          return { snapshotSequence: 0, projects: [], threads, updatedAt: STARTED_AT };
        }),
      getThreadShellById: (threadId) => Effect.succeed(Option.fromNullishOr(byId.get(threadId))),
    }),
    Layer.mock(ProjectionThreadMessageRepository)({
      getByThreadAndMessageId: () => Effect.succeed(Option.none()),
    }),
    Layer.mock(ProviderService)({
      listSessionsInventory: () =>
        Effect.sync(() => {
          inventoryReads++;
          return { available: true, sessions };
        }),
    }),
    Layer.mock(OrchestrationEngineService)({
      dispatch: (command) => Effect.sync(() => ({ sequence: commands.push(command) })),
    }),
  );
  return {
    layer,
    commands,
    shellReads: () => shellReads,
    inventoryReads: () => inventoryReads,
    setSessions: (value: ReadonlyArray<ProviderSession>) => {
      sessions = value;
    },
    signalGap: () => {
      gap = true;
    },
    start: Effect.gen(function* () {
      const recovery = yield* makeProviderReplayRecovery;
      yield* Effect.forkScoped(
        recovery.monitor(
          () => Number.MAX_SAFE_INTEGER,
          () => {
            const pending = gap;
            gap = false;
            return pending;
          },
        ),
      );
    }),
  };
}

it.effect(
  "reaches older targets beyond the first page and rechecks a blocked target when idle",
  () => {
    const healthy = Array.from({ length: 130 }, (_, index) =>
      runningThread(`healthy-${index}`, "2026-12-12T00:00:30.000Z"),
    );
    const idle = runningThread("older-idle");
    const active = runningThread("older-active");
    const test = fixture([...healthy, idle, active]);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const thread of [idle, active]) {
        yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
        VALUES ('provider-daemon', ${COMPLETED_AT}, ${completion(thread)})`;
      }
      test.setSessions([
        {
          threadId: active.id,
          provider: PROVIDER,
          providerInstanceId: INSTANCE,
          status: "running",
          activeTurnId: active.latestTurn!.turnId,
          runtimeMode: "full-access",
          createdAt: STARTED_AT,
          updatedAt: STARTED_AT,
        },
      ]);
      yield* test.start;
      yield* TestClock.adjust("6 seconds");
      test.signalGap();
      yield* TestClock.adjust("2 seconds");
      expect(test.commands).toEqual([]);
      yield* TestClock.adjust("2 seconds");
      expect(test.commands).toEqual([
        expect.objectContaining({
          type: "thread.session.reconcile-terminal",
          threadId: idle.id,
        }),
      ]);
      const initialInventoryReads = test.inventoryReads();
      yield* TestClock.adjust("8 seconds");
      expect(test.inventoryReads()).toBeGreaterThan(initialInventoryReads);
      expect(test.commands).toHaveLength(1);
      test.setSessions([]);
      yield* TestClock.adjust("4 seconds");
      expect(test.commands[1]).toEqual(
        expect.objectContaining({
          type: "thread.session.reconcile-terminal",
          threadId: active.id,
        }),
      );
      yield* TestClock.adjust("8 seconds");
      expect(test.commands).toHaveLength(2);
      expect(test.shellReads()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(test.layer));
  },
);

it.effect("rechecks exact startup targets after delayed journal normalization", () => {
  const thread = runningThread("startup-normalized");
  const test = fixture([thread]);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
      VALUES ('provider-supervisor', ${COMPLETED_AT}, ${"legacy placeholder"})`;
    yield* test.start;
    yield* TestClock.adjust("5 seconds");
    expect(test.shellReads()).toBe(1);
    expect(test.commands).toEqual([]);
    yield* sql`UPDATE provider_daemon_events SET event_json=${completion(thread)}
      WHERE owner_key='provider-supervisor'`;
    yield* TestClock.adjust("1 second");
    expect(test.commands).toEqual([
      expect.objectContaining({
        type: "thread.session.reconcile-terminal",
        threadId: thread.id,
      }),
    ]);
    expect(test.shellReads()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(test.layer));
});

it.effect("retries aggregate evidence overflow in smaller batches", () => {
  const threads = Array.from({ length: 40 }, (_, index) => runningThread(`evidence-${index}`));
  const test = fixture(threads);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const thread of threads) {
      const item = encodeEvent({
        type: "item.completed",
        eventId: EventId.make(`item-${thread.id}`),
        itemId: RuntimeItemId.make(`item-${thread.id}`),
        threadId: thread.id,
        turnId: thread.latestTurn!.turnId,
        provider: PROVIDER,
        providerInstanceId: INSTANCE,
        createdAt: COMPLETED_AT,
        payload: {
          itemType: "assistant_message",
          status: "completed",
          detail: "x".repeat(250_000),
        },
      });
      yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
        VALUES ('provider-daemon', ${COMPLETED_AT}, ${completion(thread)}),
          ('provider-daemon', ${COMPLETED_AT}, ${item})`;
    }
    yield* test.start;
    yield* TestClock.adjust("6 seconds");
    test.signalGap();
    yield* TestClock.adjust("3 seconds");
    expect(test.commands.length).toBeGreaterThan(0);
    expect(test.commands.length).toBeLessThan(threads.length);
    yield* TestClock.adjust("7 seconds");
    expect(test.commands).toHaveLength(threads.length);
    expect(
      new Set(test.commands.map((command) => ("threadId" in command ? command.threadId : ""))),
    ).toEqual(new Set(threads.map((thread) => thread.id)));
    expect(test.shellReads()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(test.layer));
});
