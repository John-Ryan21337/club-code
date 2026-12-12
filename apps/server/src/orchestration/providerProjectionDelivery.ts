import type { ProviderRuntimeEvent } from "@cafecode/contracts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { isSqlError } from "effect/unstable/sql/SqlError";
import * as Schedule from "effect/Schedule";
import { recordProviderRuntimeIngestionRetry } from "../providerDaemon/ProviderRuntimeIngestionProgress.ts";

function isDatabaseLock(error: unknown) {
  if (!(error && typeof error === "object" && "cause" in error && isSqlError(error.cause)))
    return false;
  const reason = error.cause.reason;
  if (reason._tag === "LockTimeoutError") return true;
  // node:sqlite can supply only errcode when used without the worker.
  const native = reason.cause;
  return (
    !!native &&
    typeof native === "object" &&
    "errcode" in native &&
    typeof native.errcode === "number" &&
    [5, 6].includes(native.errcode & 0xff)
  );
}

// Retry the exact SQL-backed read or idempotent command, not the event handler.
// Handler replay might append the same token to a mutable buffer twice. Never
// retry provider operations or a rejected orchestration command here.
export function retryProjectionSql<A, E extends { readonly _tag: string }, R>(
  operation: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    let attempts = 0;
    while (true) {
      const result = yield* Effect.result(operation);
      if (Result.isSuccess(result)) return result.success;
      if (
        result.failure._tag !== "PersistenceSqlError" ||
        (attempts >= 6 && !isDatabaseLock(result.failure))
      ) {
        return yield* Effect.fail(result.failure);
      }
      recordProviderRuntimeIngestionRetry();
      if (attempts === 0 || attempts % 30 === 0) {
        yield* Effect.logWarning("provider projection waiting for storage", {
          attempts: attempts + 1,
        });
      }
      yield* Effect.sleep(Math.min(2_000, 25 * 2 ** Math.min(attempts++, 7)));
    }
  });
}

// Store a failure before acknowledging its cursor. This is history for quiet
// reconciliation only. Re-running a partially applied handler could append text
// twice or revive an expired approval. Preserve the original JSON where present
// so evidence from both owners can still be compared byte for byte.
export function preserveFailedProjection(
  sql: SqlClient.SqlClient,
  cursor: number,
  event: ProviderRuntimeEvent,
) {
  const encoded = JSON.stringify(event);
  return sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO provider_projection_failures(cursor, owner_key, event_json)
      VALUES (${cursor}, 'provider-projection-failure', COALESCE((
        SELECT event_json FROM provider_daemon_events
        WHERE owner_key='provider-daemon' AND cursor=${cursor}
          AND json_valid(event_json) AND json_extract(event_json, '$.eventId')=${event.eventId}
      ), ${encoded}))
      ON CONFLICT(cursor) DO NOTHING`;
        const removed = yield* sql`DELETE FROM provider_projection_failures WHERE cursor IN (
      SELECT cursor FROM (
        SELECT cursor, row_number() OVER (ORDER BY cursor DESC) AS position,
          SUM(octet_length(event_json)) OVER (ORDER BY cursor DESC) AS bytes
        FROM provider_projection_failures
      ) WHERE position > 128 OR bytes > 16777216
    ) RETURNING cursor`;
        if (removed.length) {
          yield* Effect.logWarning(
            "provider projection failure history reached its retention limit",
            {
              evicted: removed.length,
            },
          );
        }
      }),
    )
    .pipe(
      // Storage itself may be unavailable. Keep the original journal protected
      // and apply backpressure only while we cannot commit even a failure record.
      Effect.retry({ schedule: Schedule.spaced("2 seconds") }),
      Effect.orDie,
    );
}

// The ingestion worker owns these entries. A cursor can cover a buffered
// token only after its entire chunk was stored or explicitly discarded by
// the existing turn lifecycle. Preserve the first cursor across all appends.
export function makeBufferedReplayBarrier() {
  const cursors = new Map<string, number>();
  let oldest = Infinity;
  let unresolved = Infinity;
  function hold(key: string, cursor: number | undefined) {
    if (cursor === undefined || cursors.has(key)) return;
    if (cursors.size >= 30_000) {
      unresolved = Math.min(unresolved, cursor);
      return;
    }
    cursors.set(key, cursor);
    oldest = Math.min(oldest, cursor);
  }
  function release(key: string) {
    const cursor = cursors.get(key);
    if (cursor === undefined) return;
    cursors.delete(key);
    if (cursor === oldest) {
      oldest = Infinity;
      for (const value of cursors.values()) oldest = Math.min(oldest, value);
    }
  }
  return {
    hold,
    release,
    firstPending: () => Math.min(oldest, unresolved),
  };
}
