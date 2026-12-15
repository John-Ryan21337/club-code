import { createHash } from "node:crypto";
import type { ProviderInstanceId, ThreadId, TurnId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

interface RuntimeRow {
  readonly providerInstanceId: ProviderInstanceId;
  readonly adapterKey: string;
  readonly runtimeMode: string;
  readonly lastSeenAt: string;
  readonly resumeCursor: string;
  readonly runtimePayload: string;
}

export function readRunningCodexBinding(sql: SqlClient.SqlClient, threadId: ThreadId) {
  return sql<RuntimeRow>`
    SELECT provider_instance_id AS "providerInstanceId", adapter_key AS "adapterKey",
      runtime_mode AS "runtimeMode", last_seen_at AS "lastSeenAt",
      resume_cursor_json AS "resumeCursor", runtime_payload_json AS "runtimePayload"
    FROM provider_session_runtime
    WHERE thread_id = ${threadId} AND provider_name = 'codex' AND status = 'running'
      AND provider_instance_id IS NOT NULL
      AND json_valid(resume_cursor_json) AND json_valid(runtime_payload_json)
  `.pipe(Effect.map(([row]) => row));
}

export function codexRuntimeBindingRevision(row: RuntimeRow): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.providerInstanceId,
        row.adapterKey,
        row.runtimeMode,
        row.lastSeenAt,
        row.resumeCursor,
        row.runtimePayload,
      ]),
    )
    .digest("hex");
}

export interface CodexInterruptionJournalTarget {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly completedAt: string;
}

const JOURNAL_PAGE_SIZE = 512;
const MAX_JOURNAL_ROWS = 125_000;
const MAX_DELTA_ROWS = 256;

export function readCodexInterruptionJournalEnd(sql: SqlClient.SqlClient) {
  return sql<{ cursor: number; daemonCursor: number }>`
    SELECT COALESCE((SELECT MAX(cursor) FROM provider_daemon_events), 0) AS cursor,
      COALESCE((SELECT MAX(cursor) FROM provider_daemon_events
        WHERE owner_key = 'provider-daemon'), 0) AS "daemonCursor"
  `.pipe(Effect.map(([row]) => row ?? { cursor: 0, daemonCursor: 0 }));
}

// Exact lifecycle checks only. Assistant item IDs can legitimately recur;
// streamed text and unrelated records cannot establish a terminal outcome.
function competingJournalRow(sql: SqlClient.SqlClient, target: CodexInterruptionJournalTarget) {
  return sql`CASE
    WHEN instr(event_json, ${JSON.stringify(target.threadId)}) = 0 THEN 0
    WHEN NOT (instr(event_json, '"turn.started"') > 0 OR
              instr(event_json, '"turn.completed"') > 0 OR
              instr(event_json, '"turn.aborted"') > 0 OR
              instr(event_json, '"runtime.error"') > 0 OR
              instr(event_json, '"codex.aggregateTurn/completionDeferred"') > 0 OR
              instr(event_json, '"codex.aggregateTurn/reopened"') > 0) THEN 0
    WHEN NOT json_valid(event_json) THEN 1
    WHEN json_extract(event_json, '$.threadId') IS NOT ${target.threadId} THEN 0
    WHEN json_extract(event_json, '$.turnId') = ${target.turnId} AND
         json_extract(event_json, '$.raw.method') IN (
           'codex.aggregateTurn/completionDeferred', 'codex.aggregateTurn/reopened'
         ) THEN 1
    WHEN json_extract(event_json, '$.type') NOT IN ('turn.started', 'turn.completed', 'turn.aborted', 'runtime.error') THEN 0
    WHEN json_extract(event_json, '$.type') = 'turn.started' THEN
      CASE WHEN json_extract(event_json, '$.createdAt') GLOB '????-??-??T??:??:??*Z' AND
                julianday(json_extract(event_json, '$.createdAt')) < julianday(${target.completedAt}) THEN 0
           ELSE 1 END
    WHEN json_extract(event_json, '$.turnId') IS NOT ${target.turnId} THEN 0
    WHEN json_extract(event_json, '$.provider') IS NOT 'codex' OR
         json_extract(event_json, '$.providerInstanceId') IS NOT ${target.providerInstanceId} OR
         json_extract(event_json, '$.providerRefs.childProviderThreadId') IS NOT NULL OR
         json_extract(event_json, '$.compaction') IS NOT NULL THEN 1
    WHEN json_extract(event_json, '$.type') = 'turn.completed' THEN
      CASE WHEN json_extract(event_json, '$.payload.state') = 'interrupted' AND
                json_extract(event_json, '$.payload.errorMessage') IS NULL THEN 0
           ELSE 1 END
    WHEN json_extract(event_json, '$.type') = 'turn.aborted' THEN
      CASE WHEN lower(json_extract(event_json, '$.payload.reason')) = 'interrupted' THEN 0
           ELSE 1 END
    ELSE 1 END`;
}

function exactThreadJournalRow(sql: SqlClient.SqlClient, threadId: ThreadId) {
  return sql`CASE
    WHEN instr(event_json, ${JSON.stringify(threadId)}) = 0 THEN 0
    WHEN NOT json_valid(event_json) THEN 1
    WHEN json_extract(event_json, '$.threadId') = ${threadId} THEN 1
    ELSE 0 END`;
}

function readJournalPage(
  sql: SqlClient.SqlClient,
  target: CodexInterruptionJournalTarget,
  after: number,
  through: number,
  maxRows: number,
  rejectAnyThreadEvent = false,
) {
  return sql<{ cursor: number; rows: number; competing: number }>`
    WITH page AS MATERIALIZED (
      SELECT cursor FROM provider_daemon_events WHERE cursor > ${after} AND cursor <= ${through}
      ORDER BY cursor LIMIT ${maxRows}
    )
    SELECT COALESCE(MAX(page.cursor), 0) AS cursor, COUNT(*) AS rows,
      COALESCE(MAX(${
        rejectAnyThreadEvent
          ? exactThreadJournalRow(sql, target.threadId)
          : competingJournalRow(sql, target)
      }), 0) AS competing
    FROM page JOIN provider_daemon_events journal ON journal.cursor = page.cursor
  `.pipe(Effect.map(([page]) => page));
}

export function hasCompetingCodexJournalHistory(
  sql: SqlClient.SqlClient,
  target: CodexInterruptionJournalTarget,
  through: number,
) {
  return Effect.gen(function* () {
    let after = 0;
    let visited = 0;
    while (after < through && visited < MAX_JOURNAL_ROWS) {
      const page = yield* readJournalPage(sql, target, after, through, JOURNAL_PAGE_SIZE);
      if (!page || page.competing) return true;
      if (page.rows < JOURNAL_PAGE_SIZE) return false;
      after = page.cursor;
      visited += page.rows;
      // Leave the writer time between pages in an unrelated busy runtime.
      yield* Effect.sleep(1);
    }
    return after < through;
  });
}

export function hasCompetingCodexJournalChanges(
  sql: SqlClient.SqlClient,
  target: CodexInterruptionJournalTarget,
  through: number,
) {
  return Effect.gen(function* () {
    const page = yield* readJournalPage(
      sql,
      target,
      through,
      Number.MAX_SAFE_INTEGER,
      MAX_DELTA_ROWS + 1,
      true,
    );
    if (!page || page.competing || page.rows > MAX_DELTA_ROWS) return true;
    // An undelivered projection for this turn still matters after its journal
    // row is pruned. A failure from a provably closed earlier turn can remain
    // in the retention-bounded table without blocking the current turn.
    const failures = yield* sql`
      SELECT 1 FROM provider_projection_failures
      WHERE CASE
        WHEN ${exactThreadJournalRow(sql, target.threadId)} = 0 THEN 0
        WHEN NOT json_valid(event_json) THEN 1
        WHEN json_type(event_json, '$.turnId') IS NOT 'text'
          OR json_extract(event_json, '$.providerRefs.childProviderThreadId') IS NOT NULL
          OR json_extract(event_json, '$.compaction') IS NOT NULL THEN 1
        WHEN EXISTS (
          SELECT 1
          FROM projection_turns previous
          JOIN projection_turns current
            ON current.thread_id = previous.thread_id AND current.turn_id = ${target.turnId}
          WHERE previous.thread_id = ${target.threadId}
            AND previous.turn_id = json_extract(event_json, '$.turnId')
            AND previous.turn_id <> current.turn_id
            AND previous.state IN ('completed', 'interrupted', 'error')
            AND current.state = 'running'
            AND previous.completed_at GLOB '????-??-??T??:??:??*Z'
            AND COALESCE(current.started_at, current.requested_at) GLOB '????-??-??T??:??:??*Z'
            AND json_extract(event_json, '$.createdAt') GLOB '????-??-??T??:??:??*Z'
            AND julianday(previous.completed_at) <
              julianday(COALESCE(current.started_at, current.requested_at))
            AND julianday(json_extract(event_json, '$.createdAt')) <
              julianday(COALESCE(current.started_at, current.requested_at))
        ) THEN 0
        ELSE 1 END = 1
      LIMIT 1
    `;
    return failures.length > 0;
  });
}
