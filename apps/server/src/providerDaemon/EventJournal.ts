// @effect-diagnostics globalDate:off
import * as Crypto from "node:crypto";

import {
  EventId,
  ProviderDriverKind,
  ProviderRuntimeEvent,
  ThreadId,
  type ProviderDaemonEventRecord,
  type ProviderRuntimeEvent as ProviderRuntimeEventValue,
} from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY, utf8ByteLength } from "@cafecode/shared/providerPipelinePolicy";
import {
  ASSISTANT_COMPLETION_MAX_BYTES,
  compactProviderRuntimeEvent,
  isProviderAssistantCompletion,
  providerRuntimeEventMaxBytes,
} from "@cafecode/shared/providerRuntimeEventCompaction";
import {
  recordProviderCompaction,
  recordProviderQuarantinedRow,
} from "@cafecode/shared/providerPipelineDiagnostics";
import * as DateTime from "effect/DateTime";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  makeEventJournalRetention,
  type ProviderDaemonJournalRetentionSnapshot,
} from "./EventJournalRetention.ts";
import { compactTurnDiffEventForJournal } from "./ProviderJournalEventCompaction.ts";

export type { ProviderDaemonJournalRetentionSnapshot } from "./EventJournalRetention.ts";
export { TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS } from "./ProviderJournalEventCompaction.ts";

const encodeProviderRuntimeEventJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderRuntimeEvent),
);
const decodeProviderRuntimeEventJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderRuntimeEvent),
);

class ProviderDaemonEventDecodeError extends Data.TaggedError("ProviderDaemonEventDecodeError")<{
  readonly cause: unknown;
}> {}

export class ProviderDaemonJournalInvalidEvent extends Data.TaggedError(
  "ProviderDaemonJournalInvalidEvent",
)<{}> {}

export interface ProviderDaemonEventJournalSnapshot {
  readonly eventCursor: number;
  readonly retainedEventCount: number;
  readonly oldestCursor: number | null;
  readonly newestCursor: number | null;
}

export interface ProviderDaemonEventJournal {
  readonly publish: (event: ProviderRuntimeEventValue) => ProviderDaemonEventRecord;
  readonly replayAfter: (cursor: number) => ReadonlyArray<ProviderDaemonEventRecord>;
  readonly subscribe: (listener: (record: ProviderDaemonEventRecord) => void) => () => void;
  readonly snapshot: () => ProviderDaemonEventJournalSnapshot;
}

export interface ProviderDaemonPersistentEventJournal {
  readonly publish: (event: ProviderRuntimeEventValue) => Effect.Effect<ProviderDaemonEventRecord>;
  readonly replayAfter: (cursor: number) => Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>>;
  readonly replayPageAfter: (
    cursor: number,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>>;
  /**
   * Reads one bounded replay page without crossing a previously captured
   * journal high-water cursor.
   *
   * The upper bound is part of the correctness contract for HTTP event-stream
   * handoff: records at or below the boundary belong to replay, while records
   * above it belong to the live queue. Keeping that distinction in the SQL
   * query prevents an active provider from extending replay indefinitely.
   */
  readonly replayPageThrough: (
    cursor: number,
    throughCursor: number,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>>;
  readonly subscribe: (listener: (record: ProviderDaemonEventRecord) => void) => () => void;
  /**
   * Installs the listener before reading the durable high-water cursor.
   * Callers must replay only through `replayBoundaryCursor` and discard queued
   * listener records at or below it. This closes the subscribe/query race
   * without charging replay duplicates against a finite live queue.
   */
  readonly subscribeWithReplayBoundary: (
    listener: (record: ProviderDaemonEventRecord) => void,
  ) => Effect.Effect<{
    readonly replayBoundaryCursor: number;
    readonly unsubscribe: () => void;
  }>;
  readonly latestCursor: Effect.Effect<number>;
  readonly snapshot: Effect.Effect<ProviderDaemonEventJournalSnapshot>;
  readonly retentionSnapshot?: Effect.Effect<ProviderDaemonJournalRetentionSnapshot>;
  /** Resolves after the bounded post-startup prune, compaction, and index work completes. */
  readonly startupMaintenance: Effect.Effect<void>;
}

export function createProviderDaemonEventJournal(options?: {
  readonly capacity?: number;
}): ProviderDaemonEventJournal {
  const capacity = Math.max(1, Math.trunc(options?.capacity ?? 50_000));
  const records: ProviderDaemonEventRecord[] = [];
  const listeners = new Set<(record: ProviderDaemonEventRecord) => void>();
  let nextCursor = 1;

  const publish = (event: ProviderRuntimeEventValue): ProviderDaemonEventRecord => {
    const compactedEvent = compactEventForJournal(event);
    const record: ProviderDaemonEventRecord = {
      cursor: nextCursor,
      emittedAt: new Date().toISOString(),
      event: compactedEvent,
    };
    nextCursor += 1;
    records.push(record);
    if (records.length > capacity) {
      records.splice(0, records.length - capacity);
    }
    for (const listener of listeners) {
      listener(record);
    }
    return record;
  };

  const replayAfter = (cursor: number): ReadonlyArray<ProviderDaemonEventRecord> => {
    const normalizedCursor = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
    return records.filter((record) => record.cursor > normalizedCursor);
  };

  const subscribe = (listener: (record: ProviderDaemonEventRecord) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const snapshot = (): ProviderDaemonEventJournalSnapshot => ({
    eventCursor: nextCursor - 1,
    retainedEventCount: records.length,
    oldestCursor: records[0]?.cursor ?? null,
    newestCursor: records.at(-1)?.cursor ?? null,
  });

  return {
    publish,
    replayAfter,
    subscribe,
    snapshot,
  };
}

function normalizeOwnerKey(ownerKey: string | undefined): string {
  const normalized = (ownerKey ?? "provider-daemon").trim();
  return normalized.length === 0 ? "provider-daemon" : normalized;
}

const PERSISTENT_JOURNAL_STARTUP_PRUNE_DELAY_MS = 5_000;
const PERSISTENT_JOURNAL_BYTE_LIMIT = 256 * 1024 * 1024;
const PERSISTENT_JOURNAL_PRESSURE_PAUSE_MS = 250;

interface PersistedEventRow {
  readonly cursor: number;
  readonly emittedAt: string;
  readonly eventJson: string;
}

const PROVIDER_DAEMON_QUARANTINE_THREAD_ID = ThreadId.make("provider-daemon-quarantine");

function normalizeCursor(cursor: number): number {
  return Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
}

function normalizeSqlNumber(value: unknown, fallback: number): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function normalizeSqlNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return normalizeSqlNumber(value, 0);
}

function rowToRecord(row: PersistedEventRow): ProviderDaemonEventRecord {
  return {
    cursor: normalizeSqlNumber(row.cursor, 0),
    emittedAt: row.emittedAt,
    event: decodeProviderRuntimeEventJson(row.eventJson),
  };
}

function runtimeEventId(event: ProviderRuntimeEventValue): string {
  return String(event.eventId);
}

function hashTextSha256(text: string): string {
  return Crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function compactEventForJournal(
  event: ProviderRuntimeEventValue,
  options?: { readonly historicalRepair?: boolean },
): ProviderRuntimeEventValue {
  // Accounting only needs the validated numeric snapshot. A provider's
  // original response can contain conversation text or private tool output.
  if (event.type === "thread.usage-accounting.updated" && event.raw !== undefined) {
    const { raw: _raw, ...snapshot } = event;
    event = snapshot;
  }
  // Keep the historical Codex diff metadata shape for compatibility with
  // existing diagnostics, then apply the canonical type-independent boundary
  // so command output and future provider payloads receive the same protection.
  const compacted = compactProviderRuntimeEvent(compactTurnDiffEventForJournal(event));
  const previousCompaction = compacted.event.compaction;
  recordProviderCompaction({
    originalBytes: previousCompaction?.originalEncodedBytes ?? compacted.stats.originalEncodedBytes,
    canonicalBytes: compacted.stats.compactedEncodedBytes,
    compacted: compacted.stats.compacted || previousCompaction !== undefined,
    ...(options?.historicalRepair === undefined
      ? {}
      : { historicalRepair: options.historicalRepair }),
  });
  return compacted.event;
}

export const makePersistentProviderDaemonEventJournal = (options?: {
  readonly capacity?: number;
  readonly byteCapacity?: number;
  readonly ownerKey?: string;
  readonly startupPruneDelayMs?: number;
}): Effect.Effect<ProviderDaemonPersistentEventJournal, never, Scope.Scope | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const capacity = Math.max(1, Math.trunc(options?.capacity ?? 50_000));
    const byteCapacity = Math.max(
      ASSISTANT_COMPLETION_MAX_BYTES,
      Math.trunc(options?.byteCapacity ?? PERSISTENT_JOURNAL_BYTE_LIMIT),
    );
    const startupPruneDelayMs = Math.max(
      0,
      Math.trunc(options?.startupPruneDelayMs ?? PERSISTENT_JOURNAL_STARTUP_PRUNE_DELAY_MS),
    );
    const ownerKey = normalizeOwnerKey(options?.ownerKey);
    const listeners = new Set<(record: ProviderDaemonEventRecord) => void>();
    const startupMaintenanceReady = yield* Deferred.make<void>();
    let pendingPublishCount = 0;
    let backfilled = false;

    // Quarantine stores metadata only. The malformed body is replaced in place
    // by a schema-valid cursor tombstone so replay can always advance without
    // retaining prompts, command output, credentials, paths, or raw errors in a
    // second forensic table.
    yield* sql`
      CREATE TABLE IF NOT EXISTS provider_daemon_event_quarantine (
        owner_key TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        emitted_at TEXT NOT NULL,
        encoded_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        category TEXT NOT NULL,
        quarantined_at TEXT NOT NULL,
        PRIMARY KEY (owner_key, cursor)
      )
    `.pipe(Effect.orDie);

    const retention = yield* makeEventJournalRetention(sql, ownerKey, {
      rowLimit: capacity,
      byteLimit: byteCapacity,
    });
    const backfillLock = yield* Semaphore.make(1);
    const ensureRetention = backfillLock.withPermit(
      Effect.gen(function* () {
        if (backfilled) return;
        yield* retention.backfill;
        backfilled = true;
      }),
    );

    const quarantinePersistedRow = Effect.fn(
      "ProviderDaemonPersistentEventJournal.quarantinePersistedRow",
    )(function* (row: PersistedEventRow, category: "schema-decode-failed" | "payload-unrepairable") {
      const cursor = normalizeSqlNumber(row.cursor, 0);
      const sha256 = hashTextSha256(row.eventJson);
      const encodedBytes = utf8ByteLength(row.eventJson);
      const quarantinedAt = DateTime.formatIso(yield* DateTime.now);
      const tombstone: ProviderRuntimeEventValue = {
        eventId: EventId.make(`provider-daemon-quarantine-${cursor}-${sha256.slice(0, 16)}`),
        provider: ProviderDriverKind.make("provider-daemon"),
        threadId: PROVIDER_DAEMON_QUARANTINE_THREAD_ID,
        createdAt: row.emittedAt,
        type: "runtime.warning",
        payload: {
          message: "Provider daemon quarantined an incompatible event record",
          detail: {
            category: "provider-daemon-quarantine-gap",
            cursor,
            encodedBytes,
            sha256,
          },
        },
      };
      const tombstoneJson = encodeProviderRuntimeEventJson(tombstone);
      yield* sql.withTransaction(Effect.gen(function* () {
        const recovered = yield* sql`
          UPDATE provider_daemon_events
          SET event_json = ${tombstoneJson}
          WHERE owner_key = ${ownerKey} AND cursor = ${cursor}
            AND octet_length(event_json) = ${encodedBytes} AND event_json <> ${tombstoneJson}
          RETURNING cursor
        `;
        if (recovered.length === 0) return;
        yield* sql`
        INSERT INTO provider_daemon_event_quarantine (
          owner_key,
          cursor,
          emitted_at,
          encoded_bytes,
          sha256,
          category,
          quarantined_at
        )
        VALUES (
          ${ownerKey},
          ${cursor},
          ${row.emittedAt},
          ${encodedBytes},
          ${sha256},
          ${category},
          ${quarantinedAt}
        )
        ON CONFLICT(owner_key, cursor) DO UPDATE SET
          encoded_bytes = excluded.encoded_bytes,
          sha256 = excluded.sha256,
          category = excluded.category,
          quarantined_at = excluded.quarantined_at
        `;
        yield* retention.recordHistoricalRepair;
        recordProviderQuarantinedRow();
      })).pipe(Effect.orDie);
      return {
        cursor,
        emittedAt: row.emittedAt,
        event: tombstone,
      } satisfies ProviderDaemonEventRecord;
    });

    const repairPersistedRow = Effect.fn(
      "ProviderDaemonPersistentEventJournal.repairPersistedRow",
    )(function* (row: PersistedEventRow) {
      const record = yield* Effect.option(
        Effect.try({
          try: () => rowToRecord(row),
          catch: (cause) => new ProviderDaemonEventDecodeError({ cause }),
        }),
      );
      if (Option.isNone(record)) {
        return yield* quarantinePersistedRow(row, "schema-decode-failed");
      }
      const original = record.value;
      const originalBytes = utf8ByteLength(row.eventJson);
      const historicalAssistant =
        isProviderAssistantCompletion(original.event) &&
        (original.event.raw !== undefined ||
          original.event.payload.data !== undefined ||
          original.event.compaction !== undefined ||
          (original.event.payload.detail !== undefined &&
            original.event.payload.assistantCompletion === undefined));
      if (!historicalAssistant && originalBytes <= providerRuntimeEventMaxBytes(original.event)) {
        return original;
      }
      let event: ProviderRuntimeEventValue;
      let eventJson: string;
      try {
        event = compactEventForJournal(original.event, { historicalRepair: true });
        eventJson = encodeProviderRuntimeEventJson(event);
      } catch {
        return yield* quarantinePersistedRow(row, "payload-unrepairable");
      }
      if (eventJson === row.eventJson) return original;
      yield* sql.withTransaction(Effect.gen(function* () {
        const repaired = yield* sql`
          UPDATE provider_daemon_events SET event_json = ${eventJson}
          WHERE owner_key = ${ownerKey} AND cursor = ${original.cursor}
            AND octet_length(event_json) = ${originalBytes} AND event_json <> ${eventJson}
          RETURNING cursor
        `;
        if (repaired.length > 0) yield* retention.recordHistoricalRepair;
      })).pipe(Effect.orDie);
      return { ...original, event } satisfies ProviderDaemonEventRecord;
    });

    const maintainHistoricalRows = Effect.gen(function* () {
      yield* ensureRetention;
      const boundary = yield* retention.latestCursor;
      let cursor = 0;
      // The partial metadata index finds the next inherited oversized row
      // without reading the payloads of intervening canonical rows.
      for (;;) {
        const rows = yield* sql<PersistedEventRow>`
          SELECT events.cursor, events.emitted_at AS "emittedAt", events.event_json AS "eventJson"
          FROM provider_daemon_journal_records AS metadata
          JOIN provider_daemon_events AS events ON events.cursor = metadata.cursor
          WHERE metadata.owner_key = ${ownerKey}
            AND metadata.cursor > ${cursor} AND metadata.cursor <= ${boundary}
            AND metadata.encoded_bytes > ${sql.literal(String(PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes))}
          ORDER BY metadata.cursor ASC LIMIT 1
        `;
        const row = rows[0];
        if (row === undefined) break;
        yield* repairPersistedRow(row);
        cursor = row.cursor;
        yield* Effect.sleep("25 millis");
      }
      while (true) {
        const pruned = yield* sql.withTransaction(Effect.gen(function* () {
          if (retention.fits(yield* retention.state, 0)) return 0;
          return yield* retention.prune(yield* retention.durableAcknowledgedThrough, false);
        }));
        if (pruned === 0) return;
        yield* Effect.yieldNow;
      }
    });

    // Establish accounting incrementally after readiness. Publishing also
    // joins that work before admitting records. Replay remains available
    // during adoption and inspects only the cursors in its next page.
    yield* ensureRetention.pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);
    yield* Effect.sleep(Duration.millis(startupPruneDelayMs)).pipe(
      Effect.andThen(maintainHistoricalRows),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(startupMaintenanceReady, undefined)),
      Effect.forkScoped,
      Effect.asVoid,
    );

    const replayPageThrough = (
      cursor: number,
      throughCursor: number,
      limit: number = PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords,
    ): Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>> =>
      Effect.gen(function* () {
        const normalizedCursor = normalizeCursor(cursor);
        const normalizedThroughCursor = normalizeCursor(throughCursor);
        if (normalizedThroughCursor <= normalizedCursor) return [];
        const normalizedLimit = Math.max(
          1,
          Math.min(normalizeCursor(limit), PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords),
        );
        const candidates = yield* sql<{ readonly cursor: number; readonly bytes: number }>`
          SELECT events.cursor,
            COALESCE(metadata.encoded_bytes, octet_length(events.event_json)) AS bytes
          FROM provider_daemon_events AS events
          LEFT JOIN provider_daemon_journal_records AS metadata ON metadata.cursor = events.cursor
          WHERE events.owner_key = ${ownerKey} AND events.cursor > ${normalizedCursor}
            AND events.cursor <= ${normalizedThroughCursor}
          ORDER BY events.cursor ASC LIMIT ${normalizedLimit}
        `.pipe(Effect.orDie);
        let pageEnd: number | undefined;
        let pageBytes = 0;
        for (const candidate of candidates) {
          // Inherited records beyond the protocol maximum are handled in
          // isolation. The first giant row is still reachable for repair.
          if (
            pageEnd !== undefined &&
            (candidate.bytes > ASSISTANT_COMPLETION_MAX_BYTES ||
              pageBytes + candidate.bytes > PROVIDER_PIPELINE_POLICY.daemonReplayPageBytes)
          ) break;
          pageEnd = candidate.cursor;
          pageBytes += candidate.bytes;
        }
        if (pageEnd === undefined) return [];
        const rows = yield* sql<PersistedEventRow>`
          SELECT cursor, emitted_at AS "emittedAt", event_json AS "eventJson"
          FROM provider_daemon_events
          WHERE owner_key = ${ownerKey} AND cursor > ${normalizedCursor} AND cursor <= ${pageEnd}
          ORDER BY cursor ASC
        `.pipe(Effect.orDie);
        // The probe can race a safe prune. Resume at the probe boundary if
        // all its rows disappeared, rather than declaring history exhausted.
        if (rows.length === 0) {
          return yield* replayPageThrough(pageEnd, throughCursor, normalizedLimit);
        }
        return yield* Effect.forEach(rows, repairPersistedRow);
      });

    const replayPageAfter = (
      cursor: number,
      limit: number = PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords,
    ): Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>> =>
      replayPageThrough(cursor, Number.MAX_SAFE_INTEGER, limit);

    const replayAfter = (cursor: number): Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>> =>
      replayPageAfter(cursor, capacity);

    const latestCursor = retention.latestCursor.pipe(Effect.orDie);

    const snapshot: Effect.Effect<ProviderDaemonEventJournalSnapshot> = Effect.gen(function* () {
      const rows = (yield* sql`
        SELECT
          (
            SELECT cursor FROM provider_daemon_events WHERE owner_key = ${ownerKey}
            ORDER BY cursor DESC LIMIT 1
          ) AS "newestCursor",
          (
            SELECT cursor FROM provider_daemon_events WHERE owner_key = ${ownerKey}
            ORDER BY cursor ASC LIMIT 1
          ) AS "oldestCursor",
          COALESCE(
            (
              SELECT retained_rows FROM provider_daemon_journal_retention
              WHERE owner_key = ${ownerKey} AND backfill_complete = 1
            ),
            (SELECT COUNT(*) FROM provider_daemon_events WHERE owner_key = ${ownerKey})
          ) AS "retainedEventCount"
      `.pipe(Effect.orDie)) as unknown as ReadonlyArray<{
        readonly retainedEventCount: number;
        readonly oldestCursor: number | null;
        readonly newestCursor: number | null;
      }>;
      const row = rows[0];
      return {
        eventCursor: normalizeSqlNumber(row?.newestCursor, 0),
        retainedEventCount: normalizeSqlNumber(row?.retainedEventCount, 0),
        oldestCursor: normalizeSqlNullableNumber(row?.oldestCursor),
        newestCursor: normalizeSqlNullableNumber(row?.newestCursor),
      };
    });

    const publish = (event: ProviderRuntimeEventValue): Effect.Effect<ProviderDaemonEventRecord> =>
      Effect.gen(function* () {
        const { compactedEvent, eventJson, bytes } = yield* Effect.try({
          try: () => {
            const compactedEvent = compactEventForJournal(event);
            const eventJson = encodeProviderRuntimeEventJson(compactedEvent);
            const bytes = utf8ByteLength(eventJson);
            if (bytes > byteCapacity || bytes > providerRuntimeEventMaxBytes(compactedEvent)) {
              throw new ProviderDaemonJournalInvalidEvent();
            }
            return { compactedEvent, eventJson, bytes };
          },
          catch: () => new ProviderDaemonJournalInvalidEvent(),
        }).pipe(Effect.orDie);
        const eventId = runtimeEventId(compactedEvent);
        if (!backfilled) yield* ensureRetention.pipe(Effect.orDie);

        // The common case is one autocommit statement. The owner row and
        // event-id probes use small indexes, and the insert triggers debit
        // usage in the same statement even for another process's writer.
        const insertIfFits = Effect.gen(function* () {
          const emittedAt = DateTime.formatIso(yield* DateTime.now);
          const [row] = yield* sql<{ readonly cursor: number }>`
            INSERT INTO provider_daemon_events(owner_key, emitted_at, event_json)
            SELECT ${ownerKey}, ${emittedAt}, ${eventJson}
            WHERE EXISTS (
              SELECT 1 FROM provider_daemon_journal_retention
              WHERE owner_key = ${ownerKey} AND retained_rows < ${capacity}
                AND retained_bytes <= ${byteCapacity - bytes}
            ) AND NOT EXISTS (
              SELECT 1 FROM provider_daemon_journal_records
              WHERE owner_key = ${ownerKey} AND event_id = ${eventId}
            ) AND NOT EXISTS (
              SELECT 1 FROM provider_daemon_journal_pruned_receipts
              WHERE owner_key = ${ownerKey} AND event_id = ${eventId}
            )
            RETURNING cursor
          `;
          return row === undefined
            ? undefined
            : { cursor: row.cursor, emittedAt, event: compactedEvent } satisfies ProviderDaemonEventRecord;
        });

        const publishUnderPressure = sql.withTransaction(Effect.gen(function* () {
          const [existing] = yield* sql<PersistedEventRow>`
            SELECT events.cursor, events.emitted_at AS "emittedAt", events.event_json AS "eventJson"
            FROM provider_daemon_journal_records AS metadata
            JOIN provider_daemon_events AS events ON events.cursor = metadata.cursor
            WHERE metadata.owner_key = ${ownerKey} AND metadata.event_id = ${eventId}
            ORDER BY metadata.cursor DESC LIMIT 1
          `;
          if (existing !== undefined) {
            const record = yield* repairPersistedRow(existing);
            if (runtimeEventId(record.event) === eventId) {
              return { type: "existing", record } as const;
            }
          }
          const [receipt] = yield* sql<{ readonly cursor: number; readonly emittedAt: string }>`
            SELECT cursor, emitted_at AS "emittedAt"
            FROM provider_daemon_journal_pruned_receipts
            WHERE owner_key = ${ownerKey} AND event_id = ${eventId}
          `;
          if (receipt !== undefined) {
            return {
              type: "existing",
              record: { ...receipt, event: compactedEvent },
            } as const;
          }

          const usage = yield* retention.state;
          if (!retention.fits(usage, bytes)) {
            const acknowledgedThrough = yield* retention.durableAcknowledgedThrough;
            const pruned = yield* retention.prune(acknowledgedThrough, false);
            const remaining = pruned > 0 ? yield* retention.state : usage;
            if (!retention.fits(remaining, bytes)) {
              if (pruned > 0) return { type: "retry" } as const;
              if (!(yield* retention.canReplaceNewest(remaining, acknowledgedThrough, bytes))) {
                return { type: "pressure" } as const;
              }
              // This is the only path that removes the current high-water
              // row, and it commits only with the replacement below.
              yield* retention.prune(acknowledgedThrough, true);
            }
          }

          const inserted = yield* insertIfFits;
          if (inserted === undefined) {
            return yield* Effect.die(new Error("provider daemon event insert did not return a row"));
          }
          return { type: "inserted", record: inserted } as const;
        }));

        const tryPublish = Effect.gen(function* () {
          const inserted = yield* insertIfFits;
          return inserted === undefined
            ? yield* publishUnderPressure
            : { type: "inserted", record: inserted } as const;
        }).pipe(
          Effect.tap((result) =>
            result.type !== "inserted" ? Effect.void : Effect.sync(() => {
              for (const listener of listeners) {
                try {
                  listener(result.record);
                } catch {
                  // A disconnected response cannot undo a committed insert
                  // or prevent the other live listeners from seeing its cursor.
                }
              }
            }),
          ),
          Effect.uninterruptible,
          Effect.orDie,
        );

        let waiting = false;
        return yield* Effect.gen(function* () {
          while (true) {
            const result = yield* tryPublish;
            switch (result.type) {
              case "existing":
              case "inserted":
                return result.record;
              case "retry":
                yield* Effect.yieldNow;
                break;
              case "pressure":
                // Never hold the database transaction while waiting for the
                // backend or daemon bridge to acknowledge more of the journal.
                if (!waiting) {
                  waiting = true;
                  pendingPublishCount += 1;
                  yield* Effect.logWarning("provider daemon journal waiting for durable coverage", {
                    owner: ownerKey,
                    rowLimit: capacity,
                    byteLimit: byteCapacity,
                  });
                }
                yield* Effect.sleep(Duration.millis(PERSISTENT_JOURNAL_PRESSURE_PAUSE_MS));
                break;
            }
          }
        }).pipe(Effect.ensuring(Effect.sync(() => {
          if (waiting) pendingPublishCount -= 1;
        })));
      });

    const subscribe = (listener: (record: ProviderDaemonEventRecord) => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };

    const subscribeWithReplayBoundary = (
      listener: (record: ProviderDaemonEventRecord) => void,
    ): Effect.Effect<{
      readonly replayBoundaryCursor: number;
      readonly unsubscribe: () => void;
    }> =>
      Effect.gen(function* () {
        // Listener installation must be synchronous and happen before the SQL
        // snapshot. A publish that races the snapshot is therefore either
        // included by the high-water cursor, captured by this listener, or
        // both; the stream-side cursor filter safely removes the overlap.
        const unsubscribe = subscribe(listener);
        const boundaryExit = yield* Effect.exit(latestCursor);
        if (Exit.isFailure(boundaryExit)) {
          unsubscribe();
          return yield* Effect.failCause(boundaryExit.cause);
        }
        return {
          replayBoundaryCursor: boundaryExit.value,
          unsubscribe,
        };
      });

    return {
      publish,
      replayAfter,
      replayPageAfter,
      replayPageThrough,
      subscribe,
      subscribeWithReplayBoundary,
      latestCursor,
      snapshot,
      retentionSnapshot: Effect.suspend(() =>
        retention.retentionSnapshot(pendingPublishCount, backfilled),
      ).pipe(Effect.orDie),
      startupMaintenance: Deferred.await(startupMaintenanceReady),
    };
  }).pipe(Effect.orDie);
