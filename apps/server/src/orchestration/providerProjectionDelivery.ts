import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { recordProviderRuntimeIngestionRetry } from "../providerDaemon/ProviderRuntimeIngestionProgress.ts";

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
      if (result.failure._tag !== "PersistenceSqlError") {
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
    block(cursor: number) {
      unresolved = Math.min(unresolved, cursor);
    },
    firstPending: () => Math.min(oldest, unresolved),
  };
}
