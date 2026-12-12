import { ASSISTANT_COMPLETION_MAX_BYTES } from "@cafecode/shared/providerRuntimeEventCompaction";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
} from "./ProviderDaemonRuntimeCursor.ts";

const BACKFILL_BATCH_SIZE = 64;
const PRUNE_BATCH_SIZE = 512;
const PRUNED_EVENT_RECEIPT_LIMIT = 4_096;

interface OwnerState {
  readonly backfillComplete: number;
  readonly indexedThrough: number;
  readonly retainedRows: number;
  readonly retainedBytes: number;
  readonly acknowledgedPrunedThrough: number;
  readonly acknowledgedPrunedCount: number;
  readonly disposablePrunedThrough: number;
  readonly disposablePrunedCount: number;
  readonly historicallyCompactedCount: number;
}

interface RetentionLimits {
  readonly rowLimit: number;
  readonly byteLimit: number;
}

export interface ProviderDaemonJournalRetentionSnapshot extends RetentionLimits {
  readonly durableAcknowledgedThrough: number;
  readonly acknowledgedPrunedThrough: number;
  readonly acknowledgedPrunedCount: number;
  readonly disposablePrunedThrough: number;
  readonly disposablePrunedCount: number;
  readonly historicallyCompactedCount: number;
  readonly protectedEventCount: number;
  readonly protectedOldestCursor: number | null;
  readonly oldestUnacknowledgedAt: string | null;
  readonly retainedBytes: number;
  readonly pendingPublishCount: number;
}

/**
 * Maintain small row metadata separately from journal payloads. Inserts,
 * repairs and deletes update counts in the same SQLite statement, including
 * while another runtime owner is writing to the database.
 */
export const makeEventJournalRetention = Effect.fn("makeEventJournalRetention")(function* (
  sql: SqlClient.SqlClient,
  ownerKey: string,
  limits: RetentionLimits,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_daemon_journal_retention (
      owner_key TEXT PRIMARY KEY,
      backfill_complete INTEGER NOT NULL DEFAULT 0,
      indexed_through INTEGER NOT NULL DEFAULT 0,
      retained_rows INTEGER NOT NULL DEFAULT 0,
      retained_bytes INTEGER NOT NULL DEFAULT 0,
      acknowledged_pruned_through INTEGER NOT NULL DEFAULT 0,
      acknowledged_pruned_count INTEGER NOT NULL DEFAULT 0,
      disposable_pruned_through INTEGER NOT NULL DEFAULT 0,
      disposable_pruned_count INTEGER NOT NULL DEFAULT 0,
      historically_compacted_count INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_daemon_journal_records (
      cursor INTEGER PRIMARY KEY,
      owner_key TEXT NOT NULL,
      encoded_bytes INTEGER NOT NULL,
      event_id TEXT,
      disposable INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_daemon_journal_pruned_receipts (
      owner_key TEXT NOT NULL,
      event_id TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      emitted_at TEXT NOT NULL,
      PRIMARY KEY (owner_key, event_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_provider_daemon_journal_pruned_cursor
    ON provider_daemon_journal_pruned_receipts(owner_key, cursor)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_provider_daemon_journal_event_id
    ON provider_daemon_journal_records(owner_key, event_id, cursor)
    WHERE event_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_provider_daemon_journal_disposable
    ON provider_daemon_journal_records(owner_key, cursor)
    WHERE disposable = 1
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_provider_daemon_journal_protected
    ON provider_daemon_journal_records(owner_key, cursor)
    WHERE disposable = 0
  `;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS idx_provider_daemon_journal_oversized
    ON provider_daemon_journal_records(owner_key, cursor)
    WHERE encoded_bytes > ${PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes}
  `);
  // Only command-output fragments are disposable. Their lifecycle records,
  // all assistant fragments, and unclassified legacy rows remain protected.
  // The size guard avoids parsing inherited multi-megabyte rows here.
  yield* sql.unsafe(`
    CREATE VIEW IF NOT EXISTS provider_daemon_journal_record_source AS
    SELECT cursor, owner_key, octet_length(event_json) AS encoded_bytes,
      CASE WHEN octet_length(event_json) <= ${ASSISTANT_COMPLETION_MAX_BYTES}
        AND json_valid(event_json)
        THEN json_extract(event_json, '$.eventId')
      END AS event_id,
      CASE WHEN octet_length(event_json) <= ${ASSISTANT_COMPLETION_MAX_BYTES}
        AND json_valid(event_json)
        THEN CASE WHEN
          json_extract(event_json, '$.type') = 'content.delta'
          AND json_extract(event_json, '$.payload.streamKind') = 'command_output'
          AND json_type(event_json, '$.payload.delta') = 'text'
          AND json_extract(event_json, '$.provider') = 'codex'
          AND json_type(event_json, '$.threadId') = 'text'
          AND length(json_extract(event_json, '$.threadId')) > 0
          AND json_type(event_json, '$.turnId') = 'text'
          AND length(json_extract(event_json, '$.turnId')) > 0
          AND json_type(event_json, '$.itemId') = 'text'
          AND length(json_extract(event_json, '$.itemId')) > 0
          AND json_type(event_json, '$.providerInstanceId') = 'text'
          AND length(json_extract(event_json, '$.providerInstanceId')) > 0
          AND json_type(event_json, '$.requestId') IS NULL
          AND json_type(event_json, '$.providerRefs.providerRequestId') IS NULL
          AND json_extract(event_json, '$.raw.source') = 'codex.app-server.notification'
          AND json_extract(event_json, '$.raw.method') = 'item/commandExecution/outputDelta'
          AND json_type(event_json, '$.raw.payload.threadId') = 'text'
          AND length(json_extract(event_json, '$.raw.payload.threadId')) > 0
          AND json_type(event_json, '$.raw.payload.turnId') = 'text'
          AND length(json_extract(event_json, '$.raw.payload.turnId')) > 0
          AND (event_json -> '$.raw.payload.itemId') = (event_json -> '$.itemId')
          AND (
            json_type(event_json, '$.providerRefs.childProviderThreadId') IS NULL
            OR (event_json -> '$.providerRefs.childProviderThreadId') = (event_json -> '$.raw.payload.threadId')
          )
        THEN 1 ELSE 0 END
        ELSE 0
      END AS disposable
    FROM provider_daemon_events
  `);
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS provider_daemon_journal_records_insert
    AFTER INSERT ON provider_daemon_journal_records BEGIN
      INSERT INTO provider_daemon_journal_retention(owner_key, retained_rows, retained_bytes)
      VALUES (NEW.owner_key, 1, NEW.encoded_bytes)
      ON CONFLICT(owner_key) DO UPDATE SET
        retained_rows = retained_rows + 1,
        retained_bytes = retained_bytes + NEW.encoded_bytes;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS provider_daemon_journal_records_delete
    AFTER DELETE ON provider_daemon_journal_records BEGIN
      UPDATE provider_daemon_journal_retention
      SET retained_rows = retained_rows - 1, retained_bytes = retained_bytes - OLD.encoded_bytes
      WHERE owner_key = OLD.owner_key;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS provider_daemon_journal_records_update
    AFTER UPDATE ON provider_daemon_journal_records BEGIN
      UPDATE provider_daemon_journal_retention
      SET retained_bytes = retained_bytes - OLD.encoded_bytes + NEW.encoded_bytes
      WHERE owner_key = NEW.owner_key;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS provider_daemon_journal_events_insert
    AFTER INSERT ON provider_daemon_events BEGIN
      INSERT INTO provider_daemon_journal_records
      SELECT * FROM provider_daemon_journal_record_source WHERE cursor = NEW.cursor;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS provider_daemon_journal_events_update
    AFTER UPDATE OF event_json ON provider_daemon_events
    WHEN OLD.event_json IS NOT NEW.event_json BEGIN
      INSERT INTO provider_daemon_journal_records
      SELECT * FROM provider_daemon_journal_record_source WHERE cursor = NEW.cursor
      ON CONFLICT(cursor) DO UPDATE SET
        encoded_bytes = excluded.encoded_bytes,
        event_id = excluded.event_id,
        disposable = excluded.disposable;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS provider_daemon_journal_events_delete
    AFTER DELETE ON provider_daemon_events BEGIN
      INSERT INTO provider_daemon_journal_pruned_receipts(owner_key, event_id, cursor, emitted_at)
      SELECT OLD.owner_key, metadata.event_id, OLD.cursor, OLD.emitted_at
      FROM provider_daemon_journal_records AS metadata
      WHERE metadata.cursor = OLD.cursor AND metadata.event_id IS NOT NULL
        AND octet_length(metadata.event_id) <= 256
      ON CONFLICT(owner_key, event_id) DO UPDATE SET
        cursor = excluded.cursor, emitted_at = excluded.emitted_at
      WHERE excluded.cursor > provider_daemon_journal_pruned_receipts.cursor;
      DELETE FROM provider_daemon_journal_records WHERE cursor = OLD.cursor;
      DELETE FROM provider_daemon_event_quarantine
      WHERE owner_key = OLD.owner_key AND cursor = OLD.cursor;
    END
  `;
  yield* sql`
    INSERT INTO provider_daemon_journal_retention(owner_key) VALUES (${ownerKey})
    ON CONFLICT(owner_key) DO NOTHING
  `;

  const state = sql<OwnerState>`
    SELECT backfill_complete AS "backfillComplete",
      indexed_through AS "indexedThrough", retained_rows AS "retainedRows",
      retained_bytes AS "retainedBytes", acknowledged_pruned_through AS "acknowledgedPrunedThrough",
      acknowledged_pruned_count AS "acknowledgedPrunedCount",
      disposable_pruned_through AS "disposablePrunedThrough",
      disposable_pruned_count AS "disposablePrunedCount",
      historically_compacted_count AS "historicallyCompactedCount"
    FROM provider_daemon_journal_retention
    WHERE owner_key = ${ownerKey}
  `.pipe(Effect.map((rows) => rows[0]!));

  const latestCursor = sql<{ readonly cursor: number }>`
    SELECT cursor FROM provider_daemon_events WHERE owner_key = ${ownerKey}
    ORDER BY cursor DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0]?.cursor ?? 0));

  const backfill = Effect.gen(function* () {
    const boundary = yield* latestCursor;
    while (true) {
      const done = yield* sql.withTransaction(
        Effect.gen(function* () {
          const { backfillComplete, indexedThrough } = yield* state;
          if (backfillComplete === 1) return true;
          const candidates = yield* sql<{ readonly cursor: number }>`
          SELECT cursor FROM provider_daemon_events
          WHERE owner_key = ${ownerKey} AND cursor > ${indexedThrough} AND cursor <= ${boundary}
          ORDER BY cursor ASC LIMIT ${BACKFILL_BATCH_SIZE}
        `;
          const through = candidates.at(-1)?.cursor ?? boundary;
          yield* sql`
          INSERT INTO provider_daemon_journal_records
          SELECT source.* FROM provider_daemon_journal_record_source AS source
          WHERE source.owner_key = ${ownerKey}
            AND source.cursor > ${indexedThrough} AND source.cursor <= ${through}
            AND NOT EXISTS (
              SELECT 1 FROM provider_daemon_journal_records AS known WHERE known.cursor = source.cursor
            )
          ON CONFLICT(cursor) DO NOTHING
        `;
          yield* sql`
          UPDATE provider_daemon_journal_retention
          SET indexed_through = ${through}, backfill_complete = ${through >= boundary ? 1 : 0}
          WHERE owner_key = ${ownerKey}
        `;
          return through >= boundary;
        }),
      );
      if (done) return;
      yield* Effect.sleep("1 millis");
    }
  });

  const projector =
    ownerKey === "provider-daemon"
      ? PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR
      : ownerKey === "provider-supervisor"
        ? PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR
        : null;
  const hasProjectionState = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projection_state'
  `.pipe(Effect.map((rows) => rows.length !== 0));
  const durableAcknowledgedThrough =
    projector === null || !hasProjectionState
      ? Effect.succeed(0)
      : sql<{ readonly cursor: number }>`
        SELECT last_applied_sequence AS cursor FROM projection_state
        WHERE projector = ${projector}
      `.pipe(Effect.map((rows) => Math.max(0, rows[0]?.cursor ?? 0)));

  const fits = (usage: OwnerState, incomingBytes: number): boolean =>
    usage.retainedRows + (incomingBytes > 0 ? 1 : 0) <= limits.rowLimit &&
    usage.retainedBytes + incomingBytes <= limits.byteLimit;

  const recordHistoricalRepair = sql`
    UPDATE provider_daemon_journal_retention
    SET historically_compacted_count = historically_compacted_count + 1
    WHERE owner_key = ${ownerKey}
  `.pipe(Effect.asVoid);

  const trimPrunedReceipts = sql`
    DELETE FROM provider_daemon_journal_pruned_receipts
    WHERE owner_key = ${ownerKey}
      AND cursor < (
        SELECT cursor FROM provider_daemon_journal_pruned_receipts
        WHERE owner_key = ${ownerKey}
        ORDER BY cursor DESC LIMIT 1 OFFSET ${PRUNED_EVENT_RECEIPT_LIMIT - 1}
      )
  `.pipe(Effect.asVoid);

  const canReplaceNewest = (
    usage: OwnerState,
    acknowledgedThrough: number,
    incomingBytes: number,
  ) =>
    Effect.gen(function* () {
      const cursor = yield* latestCursor;
      const [newest] = yield* sql<{ readonly encodedBytes: number; readonly disposable: number }>`
        SELECT encoded_bytes AS "encodedBytes", disposable
        FROM provider_daemon_journal_records WHERE cursor = ${cursor}
      `;
      return (
        newest !== undefined &&
        (cursor <= acknowledgedThrough || newest.disposable === 1) &&
        fits(
          {
            ...usage,
            retainedRows: usage.retainedRows - 1,
            retainedBytes: usage.retainedBytes - newest.encodedBytes,
          },
          incomingBytes,
        )
      );
    });

  /**
   * Clean up one bounded batch in the invoking transaction. Keep the newest
   * row as the owner's durable high-water cursor, including under pressure.
   * A caller can make room by deleting that row only in the transaction that
   * commits its replacement.
   */
  const prune = (acknowledgedThrough: number, includeLatest: boolean) =>
    Effect.gen(function* () {
      const newest = yield* latestCursor;
      const through = includeLatest ? newest : newest - 1;
      const batch = Math.max(1, Math.min(PRUNE_BATCH_SIZE, Math.floor(limits.rowLimit / 10)));
      const covered = yield* sql<{ readonly cursor: number }>`
        DELETE FROM provider_daemon_events
        WHERE cursor IN (
          SELECT cursor FROM provider_daemon_events
          WHERE owner_key = ${ownerKey} AND cursor <= ${Math.min(through, acknowledgedThrough)}
          ORDER BY cursor ASC LIMIT ${batch}
        )
        RETURNING cursor
      `;
      if (covered.length > 0) {
        yield* sql`
          UPDATE provider_daemon_journal_retention
          SET acknowledged_pruned_count = acknowledged_pruned_count + ${covered.length},
              acknowledged_pruned_through = MAX(acknowledged_pruned_through,
                ${Math.max(...covered.map(({ cursor }) => cursor))})
          WHERE owner_key = ${ownerKey}
        `;
        yield* trimPrunedReceipts;
        return covered.length;
      }
      const disposable = yield* sql<{ readonly cursor: number }>`
        DELETE FROM provider_daemon_events
        WHERE cursor IN (
          SELECT cursor FROM provider_daemon_journal_records
          WHERE owner_key = ${ownerKey} AND disposable = 1 AND cursor <= ${through}
          ORDER BY cursor ASC LIMIT ${batch}
        )
        RETURNING cursor
      `;
      if (disposable.length > 0) {
        yield* sql`
          UPDATE provider_daemon_journal_retention
          SET disposable_pruned_count = disposable_pruned_count + ${disposable.length},
              disposable_pruned_through = MAX(disposable_pruned_through,
                ${Math.max(...disposable.map(({ cursor }) => cursor))})
          WHERE owner_key = ${ownerKey}
        `;
        yield* trimPrunedReceipts;
      }
      return disposable.length;
    });

  const retentionSnapshot = (pendingPublishCount: number, backfilled: boolean) =>
    Effect.gen(function* () {
      const usage = yield* state;
      const acknowledgedThrough = yield* durableAcknowledgedThrough;
      type Coverage = {
        readonly protectedEventCount: number;
        readonly protectedOldestCursor: number | null;
      };
      const [coverage] = backfilled
        ? yield* sql<Coverage>`
            SELECT COUNT(*) AS "protectedEventCount", MIN(cursor) AS "protectedOldestCursor"
            FROM provider_daemon_journal_records
            WHERE owner_key = ${ownerKey} AND cursor > ${acknowledgedThrough} AND disposable = 0
          `
        : yield* sql<Coverage>`
            SELECT COUNT(*) AS "protectedEventCount", MIN(events.cursor) AS "protectedOldestCursor"
            FROM provider_daemon_events AS events
            LEFT JOIN provider_daemon_journal_records AS metadata ON metadata.cursor = events.cursor
            WHERE events.owner_key = ${ownerKey} AND events.cursor > ${acknowledgedThrough}
              AND COALESCE(metadata.disposable, 0) = 0
          `;
      const oldest = coverage?.protectedOldestCursor ?? null;
      const [oldestEvent] =
        oldest === null
          ? []
          : yield* sql<{ readonly emittedAt: string }>`
        SELECT emitted_at AS "emittedAt" FROM provider_daemon_events WHERE cursor = ${oldest}
      `;
      return {
        ...limits,
        durableAcknowledgedThrough: acknowledgedThrough,
        acknowledgedPrunedThrough: usage.acknowledgedPrunedThrough,
        acknowledgedPrunedCount: usage.acknowledgedPrunedCount,
        disposablePrunedThrough: usage.disposablePrunedThrough,
        disposablePrunedCount: usage.disposablePrunedCount,
        historicallyCompactedCount: usage.historicallyCompactedCount,
        protectedEventCount: coverage?.protectedEventCount ?? 0,
        protectedOldestCursor: oldest,
        oldestUnacknowledgedAt: oldestEvent?.emittedAt ?? null,
        retainedBytes: usage.retainedBytes,
        pendingPublishCount,
      } satisfies ProviderDaemonJournalRetentionSnapshot;
    });

  return {
    state,
    latestCursor,
    backfill,
    durableAcknowledgedThrough,
    fits,
    canReplaceNewest,
    prune,
    recordHistoricalRepair,
    retentionSnapshot,
  };
});
