import { OrchestrationCommand } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import { recordProviderRuntimeIngestionRetry } from "../providerDaemon/ProviderRuntimeIngestionProgress.ts";

type Append = Extract<OrchestrationCommand, { type: "thread.activity.append" }>;
export const isRequestProjection = (command: Append) =>
  [
    "approval.requested",
    "approval.resolved",
    "user-input.requested",
    "user-input.resolved",
  ].includes(command.activity.kind);

const decode = Schema.decodeUnknownExit(Schema.fromJsonString(OrchestrationCommand));

// The ingestion worker is the only producer. A separate consumer may delete
// committed rows. Never send a request, answer, or provider RPC from this path.
export function pendingRequestActivities(
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  onDelivered: () => void,
) {
  const append = (command: Append) =>
    Effect.gen(function* () {
      const prior =
        yield* sql`SELECT 1 FROM provider_pending_activities WHERE thread_id=${command.threadId} LIMIT 1`;
      if (!prior.length) {
        const exit = yield* Effect.exit(engine.dispatch(command));
        if (exit._tag === "Success") {
          // A direct resolution may release a terminal that a previous
          // recovery pass correctly skipped while the request was open.
          if (
            command.activity.kind === "approval.resolved" ||
            command.activity.kind === "user-input.resolved"
          )
            onDelivered();
          return;
        }
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
        yield* Effect.logWarning("provider request display deferred", {
          kind: command.activity.kind,
        });
      }
      const encoded = JSON.stringify(command);
      // If even this independent durable queue is full, apply backpressure
      // until its consumer frees space. Do not acknowledge a lost prompt.
      while (true) {
        const [state] = yield* sql<{ bytes: number; count: number }>`
        SELECT COALESCE(SUM(octet_length(command_json)),0) AS bytes, COUNT(*) AS count FROM provider_pending_activities`;
        if (
          state &&
          state.count < 2048 &&
          state.bytes + Buffer.byteLength(encoded) <= 32 * 1024 * 1024
        )
          break;
        yield* Effect.sleep(500);
      }
      yield* sql`INSERT INTO provider_pending_activities(command_id, thread_id, command_json)
      VALUES (${command.commandId}, ${command.threadId}, ${encoded})
      ON CONFLICT(command_id) DO NOTHING`;
    }).pipe(Effect.retry({ schedule: Schedule.spaced("1 second") }), Effect.orDie);

  let last = 0;
  const drain = Effect.gen(function* () {
    for (let i = 0; i < 16; i++) {
      const [row] = yield* sql<{
        ordinal: number;
        commandJson: string;
        threadId: string;
        commandId: string;
      }>`
        SELECT ordinal, command_json AS commandJson, command_id AS commandId, thread_id AS threadId
        FROM provider_pending_activities AS a
        WHERE ordinal > ${last} AND NOT EXISTS (
          SELECT 1 FROM provider_pending_activities AS b WHERE b.thread_id=a.thread_id AND b.ordinal<a.ordinal
        ) ORDER BY ordinal LIMIT 1`;
      if (!row) {
        last = 0;
        break;
      }
      last = row.ordinal;
      const parsed = decode(row.commandJson);
      if (
        parsed._tag !== "Success" ||
        parsed.value.type !== "thread.activity.append" ||
        !isRequestProjection(parsed.value) ||
        parsed.value.threadId !== row.threadId ||
        parsed.value.commandId !== row.commandId
      ) {
        yield* Effect.logWarning("invalid pending provider request projection", {
          ordinal: row.ordinal,
        });
        continue;
      }
      recordProviderRuntimeIngestionRetry();
      const result = yield* Effect.exit(engine.dispatch(parsed.value));
      if (result._tag === "Failure") {
        if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt;
        // A thread may have been explicitly deleted during an outage. Only
        // a durable tombstone makes a deferred request permanently obsolete.
        // An absent projection may just be lagging and must remain queued.
        const removed = yield* sql`DELETE FROM provider_pending_activities
          WHERE thread_id=${row.threadId} AND EXISTS (
            SELECT 1 FROM projection_threads WHERE thread_id=${row.threadId} AND deleted_at IS NOT NULL
          ) RETURNING ordinal`;
        if (removed.length)
          yield* Effect.logInfo("retired deferred displays for a deleted thread", {
            count: removed.length,
          });
        continue;
      }
      yield* sql`DELETE FROM provider_pending_activities WHERE ordinal=${row.ordinal} AND command_id=${row.commandId}`;
      onDelivered();
    }
  });
  return {
    append,
    monitor: Effect.forever(
      Effect.sleep(1000).pipe(
        Effect.andThen(drain),
        Effect.catch(() => Effect.void),
      ),
    ),
  };
}
