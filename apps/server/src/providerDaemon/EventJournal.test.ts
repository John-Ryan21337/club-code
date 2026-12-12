import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRuntimeEvent as ProviderRuntimeEventSchema,
  RuntimeItemId,
  RuntimeRequestId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY, utf8ByteLength } from "@cafecode/shared/providerPipelinePolicy";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  createProviderDaemonEventJournal,
  makePersistentProviderDaemonEventJournal,
  TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS,
} from "./EventJournal.ts";
import {
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
} from "./ProviderDaemonRuntimeCursor.ts";

const encodeProviderRuntimeEventJsonForTest = Schema.encodeSync(
  Schema.fromJsonString(ProviderRuntimeEventSchema),
);

function encodedRuntimeEventBytes(event: ProviderRuntimeEvent | undefined): number {
  return event === undefined ? 0 : utf8ByteLength(encodeProviderRuntimeEventJsonForTest(event));
}

function makeRuntimeEvent(id: string): ProviderRuntimeEvent {
  return {
    eventId: EventId.make(id),
    provider: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    threadId: ThreadId.make("thread-1"),
    createdAt: "1970-01-01T00:00:00.000Z",
    type: "session.started",
    payload: {
      message: id,
    },
  };
}

function makeTurnDiffEvent(id: string, diff: string): ProviderRuntimeEvent {
  return {
    eventId: EventId.make(id),
    provider: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    threadId: ThreadId.make("thread-1"),
    turnId: TurnId.make("turn-1"),
    createdAt: "1970-01-01T00:00:00.000Z",
    type: "turn.diff.updated",
    raw: {
      source: "codex.app-server.notification",
      method: "turn/diff/updated",
      payload: {
        threadId: "provider-thread-1",
        turnId: "turn-1",
        diff,
      },
    },
    payload: {
      unifiedDiff: diff,
    },
  };
}

function makeCommandEvent(id: string, output: string): ProviderRuntimeEvent {
  return {
    eventId: EventId.make(id),
    provider: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    threadId: ThreadId.make("thread-1"),
    turnId: TurnId.make("turn-1"),
    createdAt: "1970-01-01T00:00:00.000Z",
    type: "item.completed",
    payload: {
      itemType: "command_execution",
      status: "completed",
      data: {
        command: "generate-output",
        aggregatedOutput: output,
      },
    },
    raw: {
      source: "codex.app-server.notification",
      payload: { item: { result: { stdout: output } } },
    },
  };
}

function makeDelta(id: string, streamKind: "command_output" | "assistant_text", delta: string) {
  return {
    ...makeRuntimeEvent(id),
    type: "content.delta",
    payload: { streamKind, delta },
  } satisfies ProviderRuntimeEvent;
}

function makeCommandDelta(id: string) {
  const itemId = RuntimeItemId.make("command-item");
  return {
    ...makeDelta(id, "command_output", "fragment"),
    turnId: TurnId.make("turn-1"),
    itemId,
    raw: {
      source: "codex.app-server.notification",
      method: "item/commandExecution/outputDelta",
      payload: { threadId: "native-thread", turnId: "native-turn", itemId },
    },
  } satisfies ProviderRuntimeEvent;
}

function makeAssistantCompletion(id: string, detail: string) {
  return {
    ...makeRuntimeEvent(id),
    type: "item.completed",
    payload: { itemType: "assistant_message", status: "completed", detail },
  } satisfies ProviderRuntimeEvent;
}

function waitForJournalPressure(
  journal: Effect.Success<ReturnType<typeof makePersistentProviderDaemonEventJournal>>,
) {
  return Effect.gen(function* () {
    const snapshot = journal.retentionSnapshot;
    if (snapshot === undefined) return yield* Effect.die("retention diagnostics missing");
    for (;;) {
      const retention = yield* snapshot;
      if (retention.pendingPublishCount > 0) return retention;
      yield* Effect.sleep("5 millis");
    }
  }).pipe(Effect.timeout("5 seconds"));
}

describe("ProviderDaemonEventJournal", () => {
  it("assigns monotonic cursors and replays events after a cursor", () => {
    const journal = createProviderDaemonEventJournal({ capacity: 10 });
    const first = journal.publish(makeRuntimeEvent("event-1"));
    const second = journal.publish(makeRuntimeEvent("event-2"));

    expect(first.cursor).toBe(1);
    expect(second.cursor).toBe(2);
    expect(journal.replayAfter(1)).toEqual([second]);
    expect(journal.snapshot()).toMatchObject({
      eventCursor: 2,
      retainedEventCount: 2,
      oldestCursor: 1,
      newestCursor: 2,
    });
  });

  it("retains only the configured capacity while preserving cursor sequence", () => {
    const journal = createProviderDaemonEventJournal({ capacity: 2 });
    journal.publish(makeRuntimeEvent("event-1"));
    const second = journal.publish(makeRuntimeEvent("event-2"));
    const third = journal.publish(makeRuntimeEvent("event-3"));

    expect(journal.replayAfter(0)).toEqual([second, third]);
    expect(journal.snapshot()).toMatchObject({
      eventCursor: 3,
      retainedEventCount: 2,
      oldestCursor: 2,
      newestCursor: 3,
    });
  });

  it("stops notifying listeners after unsubscribe", () => {
    const journal = createProviderDaemonEventJournal();
    const received: number[] = [];
    const unsubscribe = journal.subscribe((record) => {
      received.push(record.cursor);
    });

    journal.publish(makeRuntimeEvent("event-1"));
    unsubscribe();
    journal.publish(makeRuntimeEvent("event-2"));

    expect(received).toEqual([1]);
  });

  it("compacts oversized command events before they enter the in-memory journal", () => {
    const journal = createProviderDaemonEventJournal();
    journal.publish(makeCommandEvent("event-large-memory-command", "x".repeat(2_000_000)));

    const event = journal.replayAfter(0)[0]?.event;
    expect(event?.eventId).toBe(EventId.make("event-large-memory-command"));
    expect(event?.compaction?.originalEncodedBytes).toBeGreaterThan(1_000_000);
    expect(encodedRuntimeEventBytes(event)).toBeLessThanOrEqual(
      PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
    );
  });

  it("preserves assistant completion detail whitespace across the persistent round-trip", async () => {
    // Journal repair and ingestion verify assistant `detail` as an exact
    // UTF-16 prefix commitment against streamed deltas. The journal is the
    // durable handoff for those events, so its encode/decode round-trip must
    // not rewrite the completion (a trimmed " The" prefix or a stripped
    // trailing newline both strand prefix repair).
    const sourceText = " The final answer.\n";
    const assistantEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-assistant-whitespace"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "1970-01-01T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: sourceText,
      },
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({ capacity: 10 });
        const published = yield* journal.publish(assistantEvent);
        // `publish` returns the record decoded back from the stored row, so
        // this asserts the persisted JSON itself, not the in-memory input.
        expect(published.event.type).toBe("item.completed");
        if (published.event.type !== "item.completed") {
          throw new Error("expected item.completed");
        }
        expect(published.event.payload.detail).toBe(sourceText);

        const freshJournal = yield* makePersistentProviderDaemonEventJournal({ capacity: 10 });
        const replayed = yield* freshJournal.replayAfter(0);
        const replayedEvent = replayed[0]?.event;
        expect(replayedEvent?.type).toBe("item.completed");
        if (replayedEvent?.type !== "item.completed") {
          throw new Error("expected replayed item.completed");
        }
        expect(replayedEvent.payload.detail).toBe(sourceText);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("keeps accounting revisions and response samples separate across daemon replay", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({ capacity: 10 });
        const turnId = TurnId.make("turn-rate");
        const payload = {
          scopeId: "ea12d1c7-428d-4e69-9fc6-338aede79a0a",
          role: "child",
          revision: 3,
          completeness: "complete",
          models: [
            {
              model: "sample-1",
              inputTokens: 1200,
              cachedInputTokens: 1000,
              cacheWriteInputTokens: 50,
              outputTokens: 40,
              reasoningOutputTokens: 20,
            },
          ],
        } as const;
        const accounting = {
          ...makeRuntimeEvent("child-accounting"),
          type: "thread.usage-accounting.updated",
          turnId,
          payload,
          raw: {
            source: "codex.app-server.notification",
            payload: { text: "must not enter accounting" },
          },
        } as const;
        const responseGeneration = { outputTokens: 10, durationMs: 500 };
        const sample = {
          ...makeRuntimeEvent("response"),
          type: "thread.token-usage.updated",
          turnId,
          payload: { usage: { usedTokens: 42, responseGeneration } },
        } as const;
        yield* journal.publish(accounting);
        yield* journal.publish(sample);
        const reopened = yield* makePersistentProviderDaemonEventJournal({ capacity: 10 });
        const replay = yield* reopened.replayAfter(0);
        expect(replay).toHaveLength(2);
        expect(replay[0]?.event).toMatchObject({ type: accounting.type, payload, turnId });
        expect(replay[0]?.event.raw).toBeUndefined();
        expect(replay[1]?.event).toEqual(sample);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("persists events for replay from a fresh journal instance", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const firstJournal = yield* makePersistentProviderDaemonEventJournal({ capacity: 10 });
        const first = yield* firstJournal.publish(makeRuntimeEvent("event-1"));
        yield* firstJournal.publish(makeRuntimeEvent("event-2"));

        const secondJournal = yield* makePersistentProviderDaemonEventJournal({ capacity: 10 });
        const replayed = yield* secondJournal.replayAfter(first.cursor);
        const snapshot = yield* secondJournal.snapshot;

        expect(replayed.map((record) => record.event.eventId)).toEqual([EventId.make("event-2")]);
        expect(snapshot.eventCursor).toBe(2);
        expect(snapshot.retainedEventCount).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("captures a replay high-water boundary and never extends bounded replay into live records", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 20,
          ownerKey: "provider-daemon",
        });
        yield* journal.publish(makeRuntimeEvent("event-before-1"));
        yield* journal.publish(makeRuntimeEvent("event-before-2"));

        const liveCursors: number[] = [];
        const subscription = yield* journal.subscribeWithReplayBoundary((record) => {
          liveCursors.push(record.cursor);
        });
        const firstLive = yield* journal.publish(makeRuntimeEvent("event-live-1"));
        const secondLive = yield* journal.publish(makeRuntimeEvent("event-live-2"));
        const replay = yield* journal.replayPageThrough(0, subscription.replayBoundaryCursor, 20);
        subscription.unsubscribe();

        expect(subscription.replayBoundaryCursor).toBe(2);
        expect(replay.map((record) => record.cursor)).toEqual([1, 2]);
        expect(liveCursors).toEqual([firstLive.cursor, secondLive.cursor]);
        expect(replay.some((record) => record.cursor > subscription.replayBoundaryCursor)).toBe(
          false,
        );
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("prunes the persistent journal to its configured owner capacity", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const daemonJournal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 2,
          ownerKey: "provider-daemon",
        });
        const supervisorJournal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-supervisor",
        });

        const first = yield* daemonJournal.publish(makeRuntimeEvent("event-daemon-1"));
        const second = yield* daemonJournal.publish(makeRuntimeEvent("event-daemon-2"));
        yield* sql`
          INSERT INTO projection_state(projector, last_applied_sequence, updated_at)
          VALUES (${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR}, ${first.cursor}, ${first.emittedAt})
        `;
        const third = yield* daemonJournal.publish(makeRuntimeEvent("event-daemon-3"));
        yield* supervisorJournal.publish(makeRuntimeEvent("event-supervisor-1"));

        expect(first.cursor).toBe(1);
        expect(second.cursor).toBe(2);
        expect(third.cursor).toBe(3);

        const replayed = yield* daemonJournal.replayAfter(0);
        const daemonSnapshot = yield* daemonJournal.snapshot;
        const supervisorSnapshot = yield* supervisorJournal.snapshot;

        expect(replayed.map((record) => record.event.eventId)).toEqual([
          EventId.make("event-daemon-2"),
          EventId.make("event-daemon-3"),
        ]);
        expect(daemonSnapshot).toMatchObject({
          eventCursor: 3,
          retainedEventCount: 2,
          oldestCursor: 2,
          newestCursor: 3,
        });
        expect(supervisorSnapshot.retainedEventCount).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("keeps unacknowledged rows and resumes admission only on the exact owner's durable cursor", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* makePersistentProviderDaemonEventJournal({ capacity: 1 });
        const supervisor = yield* makePersistentProviderDaemonEventJournal({
          capacity: 1,
          ownerKey: "provider-supervisor",
        });
        const first = yield* journal.publish(makeRuntimeEvent("daemon-uncovered"));
        const other = yield* supervisor.publish(makeRuntimeEvent("supervisor-covered"));
        yield* sql`
          INSERT INTO projection_state(projector, last_applied_sequence, updated_at)
          VALUES (${PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR}, ${other.cursor}, ${other.emittedAt})
        `;
        const waiting = yield* journal
          .publish(makeRuntimeEvent("daemon-next"))
          .pipe(Effect.forkScoped);
        const pressure = yield* waitForJournalPressure(journal);

        expect(pressure).toMatchObject({
          durableAcknowledgedThrough: 0,
          protectedEventCount: 1,
          protectedOldestCursor: first.cursor,
          oldestUnacknowledgedAt: first.emittedAt,
          pendingPublishCount: 1,
          disposablePrunedCount: 0,
        });
        expect(yield* journal.replayPageAfter(0)).toEqual([first]);
        expect(yield* journal.latestCursor).toBe(first.cursor);
        // Replaying the retained ID is admitted even while full.
        expect(yield* journal.publish(first.event)).toEqual(first);

        yield* sql`
          INSERT INTO projection_state(projector, last_applied_sequence, updated_at)
          VALUES (${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR}, ${first.cursor}, ${first.emittedAt})
        `;
        const next = yield* Fiber.join(waiting).pipe(Effect.timeout("5 seconds"));
        expect(next.cursor).toBeGreaterThan(other.cursor);
        expect(yield* journal.replayPageAfter(0)).toEqual([next]);
        expect(yield* supervisor.replayPageAfter(0)).toEqual([other]);
        expect(yield* journal.publish(first.event)).toEqual(first);
        expect(yield* journal.retentionSnapshot!).toMatchObject({
          acknowledgedPrunedThrough: first.cursor,
          acknowledgedPrunedCount: 1,
          protectedOldestCursor: next.cursor,
          pendingPublishCount: 0,
        });
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("limits catch-up sampling to a proven prefix and keeps a real checkpoint", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({ capacity: 100 });
        const records = yield* Effect.forEach(
          Array.from({ length: 40 }, (_, i) => i),
          (i) => journal.publish(makeCommandDelta(`output-${i}`)),
        );
        const protectedRow = yield* journal.publish({
          ...makeCommandDelta("correlated"),
          requestId: RuntimeRequestId.make("request"),
        });
        const tail = yield* journal.publish(makeCommandDelta("tail"));
        expect(yield* journal.commandReplayPrefix!(0, records[30]!.cursor)).toEqual({
          cursor: 0,
          skipped: 0,
        });
        expect(yield* journal.commandReplayPrefix!(0, records[39]!.cursor)).toEqual({
          cursor: records[38]!.cursor,
          skipped: 39,
        });
        const prefix = yield* journal.commandReplayPrefix!(0, tail.cursor);
        expect(prefix).toEqual({ cursor: records[39]!.cursor, skipped: 40 });
        expect(yield* journal.replayPageThrough(prefix.cursor, tail.cursor)).toEqual([
          protectedRow,
          tail,
        ]);
        expect((yield* journal.snapshot).retainedEventCount).toBe(42);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("makes only scoped native command-output fragments disposable under pressure", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({ capacity: 7 });
        const begin = yield* journal.publish(makeRuntimeEvent("session-started"));
        const delta = yield* journal.publish(
          makeDelta("assistant-delta", "assistant_text", "text "),
        );
        const correlated = yield* journal.publish({
          ...makeCommandDelta("correlated-output"),
          requestId: RuntimeRequestId.make("request-1"),
        });
        const claude = yield* journal.publish({
          ...makeCommandDelta("claude-output"),
          provider: ProviderDriverKind.make("claude"),
          raw: { source: "claude.sdk.message", method: "claude/user", payload: {} },
        });
        const unknown = yield* journal.publish({
          ...makeCommandDelta("unknown-output"),
          raw: { source: "codex.app-server.notification", method: "unknown", payload: {} },
        });
        const unscoped = yield* journal.publish(
          makeDelta("unscoped-output", "command_output", "fragment"),
        );
        const output = yield* journal.publish(makeCommandDelta("command-output"));
        const completion = yield* journal.publish(
          makeAssistantCompletion("assistant-completion", "text 🙂"),
        );
        const replay = yield* journal.replayPageAfter(0);

        expect(replay).toEqual([begin, delta, correlated, claude, unknown, unscoped, completion]);
        expect(yield* journal.latestCursor).toBe(completion.cursor);
        expect(yield* journal.retentionSnapshot!).toMatchObject({
          disposablePrunedCount: 1,
          disposablePrunedThrough: output.cursor,
          acknowledgedPrunedCount: 0,
          protectedEventCount: 7,
        });
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("bounds retained UTF-8 bytes and retains supported exact assistant completions", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          byteCapacity: 1_048_576,
          startupPruneDelayMs: 0,
        });
        const text = "🙂".repeat(150_000);
        const first = yield* journal.publish(makeAssistantCompletion("answer-1", text));
        const next = yield* journal
          .publish(makeAssistantCompletion("answer-2", text))
          .pipe(Effect.forkScoped);
        const pressure = yield* waitForJournalPressure(journal);
        expect(pressure.retainedBytes).toBeGreaterThanOrEqual(600_000);
        expect(pressure.retainedBytes).toBeLessThan(pressure.byteLimit);
        expect(yield* journal.replayPageAfter(0)).toEqual([first]);
        expect(first.event).toMatchObject({ payload: { detail: text } });
        expect(yield* journal.retentionSnapshot!).toMatchObject({ historicallyCompactedCount: 0 });

        yield* sql`
          INSERT INTO projection_state(projector, last_applied_sequence, updated_at)
          VALUES (${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR}, ${first.cursor}, ${first.emittedAt})
        `;
        const last = yield* Fiber.join(next).pipe(Effect.timeout("5 seconds"));
        expect(yield* journal.replayPageAfter(0)).toEqual([last]);
        expect(last.event).toMatchObject({ payload: { detail: text } });
        expect((yield* journal.retentionSnapshot!).retainedBytes).toBeLessThan(pressure.byteLimit);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("treats repeated persistent runtime event ids as idempotent replay", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
          startupPruneDelayMs: 0,
        });
        yield* journal.startupMaintenance;
        const first = yield* journal.publish(makeRuntimeEvent("event-replayed"));
        const duplicate = yield* journal.publish(makeRuntimeEvent("event-replayed"));
        const replayed = yield* journal.replayAfter(0);
        const snapshot = yield* journal.snapshot;

        expect(duplicate.cursor).toBe(first.cursor);
        expect(replayed.map((record) => record.event.eventId)).toEqual([
          EventId.make("event-replayed"),
        ]);
        expect(snapshot.retainedEventCount).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("compacts large turn diff events before persistent journal replay", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
        });
        const largeDiff = "+".repeat(TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS + 1);

        yield* journal.publish(makeTurnDiffEvent("event-large-diff", largeDiff));
        const replayed = yield* journal.replayAfter(0);
        const event = replayed[0]?.event;

        expect(event?.type).toBe("turn.diff.updated");
        if (event?.type !== "turn.diff.updated") {
          return;
        }

        const rawPayload = event.raw?.payload as Record<string, unknown> | undefined;
        expect(event.payload.unifiedDiff).toHaveLength(4_096);
        expect(rawPayload?.diff).toBeUndefined();
        expect(rawPayload?.diffPreview).toHaveLength(4_096);
        expect(rawPayload?.diffCharLength).toBe(largeDiff.length);
        expect(rawPayload?.diffTruncated).toBe(true);
        expect(rawPayload?.compactedForProviderJournal).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("compacts oversized command events before persistent journal replay", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
        });
        yield* journal.publish(
          makeCommandEvent("event-large-persistent-command", "x".repeat(2_000_000)),
        );

        const event = (yield* journal.replayAfter(0))[0]?.event;
        expect(event?.eventId).toBe(EventId.make("event-large-persistent-command"));
        expect(event?.compaction?.originalEncodedBytes).toBeGreaterThan(1_000_000);
        expect(encodedRuntimeEventBytes(event)).toBeLessThanOrEqual(
          PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
        );
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("compacts inherited large turn diff rows during startup maintenance", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const largeDiff = "+".repeat(TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS + 1);
        const event = makeTurnDiffEvent("event-inherited-large-diff", largeDiff);
        yield* sql`
          INSERT INTO provider_daemon_events (
            owner_key,
            emitted_at,
            event_json
          )
          VALUES (
            ${"provider-daemon"},
            ${"1970-01-01T00:00:00.000Z"},
            ${encodeProviderRuntimeEventJsonForTest(event)}
          )
        `;

        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
          startupPruneDelayMs: 0,
        });
        yield* journal.startupMaintenance;
        const compacted = (yield* journal.replayAfter(0))[0]?.event;

        expect(compacted?.type).toBe("turn.diff.updated");
        if (compacted?.type !== "turn.diff.updated") {
          return;
        }
        const rawPayload = compacted.raw?.payload as Record<string, unknown> | undefined;
        expect(compacted.payload.unifiedDiff).toHaveLength(4_096);
        expect(rawPayload?.diff).toBeUndefined();
        expect(rawPayload?.diffPreview).toHaveLength(4_096);
        expect(rawPayload?.diffCharLength).toBe(largeDiff.length);
        expect(rawPayload?.diffTruncated).toBe(true);
        expect(rawPayload?.compactedForProviderJournal).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("compacts inherited large turn diff rows before replay decodes them", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const largeDiff = `diff --git a/file.txt b/file.txt\n${"+".repeat(300_000)}`;
        const before = makeRuntimeEvent("event-before-large-diff");
        const large = makeTurnDiffEvent("event-replay-large-diff", largeDiff);
        const after = makeRuntimeEvent("event-after-large-diff");
        for (const event of [before, large, after]) {
          yield* sql`
            INSERT INTO provider_daemon_events (
              owner_key,
              emitted_at,
              event_json
            )
            VALUES (
              ${"provider-daemon"},
              ${"1970-01-01T00:00:00.000Z"},
              ${encodeProviderRuntimeEventJsonForTest(event)}
            )
          `;
        }

        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
          startupPruneDelayMs: 60_000,
        });
        expect(
          (yield* journal.replayPageThrough(0, 1, 1)).map(({ event }) => event.eventId),
        ).toEqual([before.eventId]);
        const [unvisited] = yield* sql<{ readonly bytes: number }>`
          SELECT octet_length(event_json) AS bytes FROM provider_daemon_events WHERE cursor = 2
        `;
        expect(unvisited?.bytes).toBeGreaterThan(PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes);
        const replayed = yield* journal.replayAfter(0);
        const compacted = replayed[1]?.event;

        expect(replayed.map((record) => record.event.eventId)).toEqual([
          EventId.make("event-before-large-diff"),
          EventId.make("event-replay-large-diff"),
          EventId.make("event-after-large-diff"),
        ]);
        expect(compacted?.type).toBe("turn.diff.updated");
        if (compacted?.type !== "turn.diff.updated") {
          return;
        }
        const rawPayload = compacted.raw?.payload as Record<string, unknown> | undefined;
        expect(compacted.payload.unifiedDiff).toHaveLength(4_096);
        expect(rawPayload?.diff).toBeUndefined();
        expect(rawPayload?.diffPreview).toHaveLength(4_096);
        expect(rawPayload?.diffCharLength).toBe(largeDiff.length);
        expect(rawPayload?.diffTruncated).toBe(true);
        expect(rawPayload?.compactedForProviderJournal).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("compacts inherited oversized command rows before replay decodes them", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const event = makeCommandEvent("event-inherited-large-command", "x".repeat(2_000_000));
        yield* sql`
          INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
          VALUES (
            ${"provider-daemon"},
            ${"1970-01-01T00:00:00.000Z"},
            ${encodeProviderRuntimeEventJsonForTest(event)}
          )
        `;

        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
          startupPruneDelayMs: 60_000,
        });
        const compacted = (yield* journal.replayAfter(0))[0]?.event;

        expect(compacted?.eventId).toBe(EventId.make("event-inherited-large-command"));
        expect(compacted?.compaction?.originalEncodedBytes).toBeGreaterThan(1_000_000);
        expect(encodedRuntimeEventBytes(compacted)).toBeLessThanOrEqual(
          PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
        );
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("preserves exact inherited assistant text and proof from oversized duplicate envelopes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const itemId = RuntimeItemId.make("legacy-agent-item");
        const detail = `  ${"🙂".repeat(93_000)}\n`;
        const native = {
          threadId: "native-thread",
          turnId: "native-turn",
          item: { id: itemId, type: "agentMessage", phase: "final_answer", text: detail },
        };
        const base = makeAssistantCompletion("legacy-large-answer", detail);
        const eventJson = encodeProviderRuntimeEventJsonForTest({
          ...base,
          itemId,
          turnId: TurnId.make(native.turnId),
          payload: { ...base.payload, data: native },
          raw: {
            source: "codex.app-server.notification",
            method: "item/completed",
            payload: native,
          },
        });
        expect(utf8ByteLength(eventJson)).toBeGreaterThan(1_048_576);
        yield* sql`
          INSERT INTO provider_daemon_events(owner_key, emitted_at, event_json)
          VALUES (${"provider-daemon"}, ${base.createdAt}, ${eventJson})
        `;
        const journal = yield* makePersistentProviderDaemonEventJournal({ startupPruneDelayMs: 0 });
        const [record] = yield* journal.replayPageAfter(0);
        yield* journal.startupMaintenance;
        expect(record?.event).toMatchObject({
          eventId: base.eventId,
          payload: {
            detail,
            assistantCompletion: {
              textStatus: "exact",
              nativeCodex: {
                threadId: native.threadId,
                turnId: native.turnId,
                itemId,
                phase: "final_answer",
              },
            },
          },
        });
        expect(record?.event.raw).toBeUndefined();
        expect((yield* journal.replayPageAfter(0))[0]).toEqual(record);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("replays a stable tombstone while preserving an unrepairable oversized original", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const original = `{"unclosed":"${"🙂".repeat(300_000)}`;
        yield* sql`
          INSERT INTO provider_daemon_events(owner_key, emitted_at, event_json)
          VALUES (${"provider-daemon"}, ${"1970-01-01T00:00:00.000Z"}, ${original})
        `;
        const journal = yield* makePersistentProviderDaemonEventJournal({ startupPruneDelayMs: 0 });
        const first = yield* journal.replayPageAfter(0);
        yield* journal.startupMaintenance;
        expect(first[0]?.event.type).toBe("runtime.warning");
        expect(yield* journal.replayPageAfter(0)).toEqual(first);
        const [retained] = yield* sql<{ readonly preserved: number }>`
          SELECT event_json = ${original} AS preserved FROM provider_daemon_events WHERE cursor = 1
        `;
        expect(retained?.preserved).toBe(1);
        expect(yield* journal.retentionSnapshot!).toMatchObject({ historicallyCompactedCount: 1 });
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("marks inherited assistant delta previews and oversized text without replaying them as exact", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const legacy = {
          ...makeDelta("legacy-preview", "assistant_text", "preview"),
          compaction: {
            version: 1,
            originalEncodedBytes: 500_000,
            compactedEncodedBytes: 100,
            sha256: "0".repeat(64),
            truncatedStrings: 1,
            omittedArrayItems: 0,
            omittedObjectKeys: 0,
            depthOmissions: 0,
          },
        } satisfies ProviderRuntimeEvent;
        const oversized = {
          ...makeDelta("legacy-oversized", "assistant_text", "🙂".repeat(300_000)),
          raw: {
            source: "codex.app-server.notification",
            method: "item/agentMessage/delta",
            payload: { threadId: "native-thread" },
          },
        } satisfies ProviderRuntimeEvent;
        for (const event of [legacy, oversized]) {
          yield* sql`
            INSERT INTO provider_daemon_events(owner_key, emitted_at, event_json)
            VALUES (${"provider-daemon"}, ${event.createdAt}, ${encodeProviderRuntimeEventJsonForTest(event)})
          `;
        }
        const journal = yield* makePersistentProviderDaemonEventJournal({
          startupPruneDelayMs: 60_000,
        });
        const [first] = yield* journal.replayPageAfter(0);
        const [second] = yield* journal.replayPageAfter(first!.cursor);
        expect(first?.event).toMatchObject({
          eventId: legacy.eventId,
          payload: { delta: "", deltaTextStatus: "legacy-compacted" },
        });
        expect(second?.event).toMatchObject({
          eventId: oversized.eventId,
          raw: { payload: { threadId: "native-thread" } },
          payload: { delta: "", deltaTextStatus: "oversized" },
        });
        expect(first?.event.compaction).toBeUndefined();
        expect(second?.event.compaction).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("durably quarantines an incompatible row and advances replay with a safe tombstone", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const malformed = '{"eventId":"broken"';
        yield* sql`
          INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
          VALUES (
            ${"provider-daemon"},
            ${"1970-01-01T00:00:00.000Z"},
            ${malformed}
          )
        `;

        const journal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
          startupPruneDelayMs: 60_000,
        });
        const replayed = yield* journal.replayAfter(0);
        const tombstone = replayed[0]?.event;
        const quarantineRows = (yield* sql`
          SELECT
            cursor,
            encoded_bytes AS "encodedBytes",
            sha256,
            category
          FROM provider_daemon_event_quarantine
          WHERE owner_key = ${"provider-daemon"}
        `) as unknown as ReadonlyArray<{
          readonly cursor: number;
          readonly encodedBytes: number;
          readonly sha256: string;
          readonly category: string;
        }>;

        expect(replayed).toHaveLength(1);
        expect(replayed[0]?.cursor).toBe(1);
        expect(tombstone?.type).toBe("runtime.warning");
        expect(quarantineRows).toEqual([
          {
            cursor: 1,
            encodedBytes: utf8ByteLength(malformed),
            sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
            category: "schema-decode-failed",
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("keeps uncovered owner history beyond the configured capacity when a journal is adopted", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const firstJournal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
        });
        yield* firstJournal.publish(makeRuntimeEvent("event-daemon-1"));
        yield* firstJournal.publish(makeRuntimeEvent("event-daemon-2"));
        yield* firstJournal.publish(makeRuntimeEvent("event-daemon-3"));

        const adoptedJournal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 1,
          ownerKey: "provider-daemon",
          startupPruneDelayMs: 0,
        });
        yield* adoptedJournal.startupMaintenance;
        const snapshot = yield* adoptedJournal.snapshot;
        const replayed = yield* adoptedJournal.replayPageAfter(0, 10);

        expect(replayed.map((record) => record.event.eventId)).toEqual([
          EventId.make("event-daemon-1"),
          EventId.make("event-daemon-2"),
          EventId.make("event-daemon-3"),
        ]);
        expect(snapshot).toMatchObject({
          eventCursor: 3,
          retainedEventCount: 3,
          oldestCursor: 1,
          newestCursor: 3,
        });
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("keeps daemon and supervisor event streams isolated in the same database", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const daemonJournal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-daemon",
        });
        const supervisorJournal = yield* makePersistentProviderDaemonEventJournal({
          capacity: 10,
          ownerKey: "provider-supervisor",
        });

        yield* daemonJournal.publish(makeRuntimeEvent("event-daemon"));
        yield* supervisorJournal.publish(makeRuntimeEvent("event-supervisor"));

        const daemonReplay = yield* daemonJournal.replayAfter(0);
        const supervisorReplay = yield* supervisorJournal.replayAfter(0);

        expect(daemonReplay.map((record) => record.event.eventId)).toEqual([
          EventId.make("event-daemon"),
        ]);
        expect(supervisorReplay.map((record) => record.event.eventId)).toEqual([
          EventId.make("event-supervisor"),
        ]);
        expect((yield* daemonJournal.snapshot).retainedEventCount).toBe(1);
        expect((yield* supervisorJournal.snapshot).retainedEventCount).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });
});
