import * as Crypto from "node:crypto";
import type { ProviderRuntimeEvent } from "@cafecode/contracts";
import {
  ASSISTANT_COMPLETION_MAX_BYTES,
  isProviderAssistantCompletion,
  isProviderAssistantTextDelta,
} from "@cafecode/shared/providerRuntimeEventCompaction";
import { utf8ByteLength } from "@cafecode/shared/providerPipelinePolicy";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

interface OversizedProjection {
  readonly eventJson: string | null;
  readonly nativeThreadId: string | null;
  readonly nativeTurnId: string | null;
  readonly nativeItemId: string | null;
  readonly nativePhase: string | null;
}

/**
 * Keep oversized legacy values inside SQLite. The largest single value that
 * can leave the connection is one supported completion. Select only variants
 * whose omitted fields are display data or duplicate provider envelopes.
 */
export const projectOversizedJournalRow = (
  sql: SqlClient.SqlClient,
  ownerKey: string,
  cursor: number,
) =>
  sql<OversizedProjection>`
    WITH source AS (
      SELECT event_json,
        CASE WHEN (
          (json_extract(event_json, '$.type') = 'item.completed'
            AND json_extract(event_json, '$.payload.itemType') = 'assistant_message')
          OR (json_extract(event_json, '$.type') = 'content.delta'
            AND json_extract(event_json, '$.payload.streamKind') = 'assistant_text')
        )
          AND json_type(event_json, '$.raw.source') = 'text'
          AND octet_length(event_json -> '$.raw.source') <= 256
          AND json_type(event_json, '$.raw.payload.threadId') = 'text'
          AND octet_length(event_json -> '$.raw.payload.threadId') <= 4096
        THEN json_object(
          'source', json(event_json -> '$.raw.source'),
          'payload', json_object('threadId', json(event_json -> '$.raw.payload.threadId'))
        ) END AS routing_raw
      FROM provider_daemon_events
      WHERE owner_key = ${ownerKey} AND cursor = ${cursor}
        AND octet_length(event_json) > ${ASSISTANT_COMPLETION_MAX_BYTES}
        AND json_valid(event_json)
    ),
    projected AS MATERIALIZED (
      SELECT routing_raw,
        CASE
          WHEN json_extract(event_json, '$.type') = 'item.completed'
            AND json_extract(event_json, '$.payload.itemType') = 'assistant_message'
          THEN
            CASE
              WHEN octet_length(event_json -> '$.payload.detail') > ${ASSISTANT_COMPLETION_MAX_BYTES}
              THEN json_set(
                json_remove(event_json, '$.raw', '$.payload.data', '$.payload.detail'),
                '$.payload.assistantCompletion',
                CASE
                  WHEN json_type(event_json, '$.compaction') = 'object'
                    OR json_extract(event_json, '$.payload.assistantCompletion.textStatus') = 'legacy-compacted'
                  THEN json('{"textStatus":"legacy-compacted"}')
                  ELSE json('{"textStatus":"oversized"}')
                END
              )
              ELSE json_remove(event_json, '$.raw', '$.payload.data')
            END
          WHEN json_extract(event_json, '$.type') = 'content.delta'
            AND json_extract(event_json, '$.payload.streamKind') = 'assistant_text'
            AND octet_length(event_json -> '$.payload.delta') > ${ASSISTANT_COMPLETION_MAX_BYTES}
          THEN json_set(
            json_remove(event_json, '$.raw'),
            '$.payload.delta', '',
            '$.payload.deltaTextStatus',
            CASE
              WHEN json_type(event_json, '$.compaction') = 'object'
                OR json_extract(event_json, '$.payload.deltaTextStatus') = 'legacy-compacted'
              THEN 'legacy-compacted'
              ELSE 'oversized'
            END
          )
          WHEN json_extract(event_json, '$.type') IN ('item.started', 'item.updated', 'item.completed')
            AND json_extract(event_json, '$.payload.itemType') = 'command_execution'
          THEN json_remove(event_json, '$.raw', '$.payload.data.aggregatedOutput')
          ELSE json_remove(event_json, '$.raw')
        END AS projected_json,
        CASE
          WHEN json_extract(event_json, '$.type') = 'item.completed'
            AND json_extract(event_json, '$.payload.itemType') = 'assistant_message'
            AND json_extract(event_json, '$.provider') = 'codex'
            AND json_extract(event_json, '$.raw.source') = 'codex.app-server.notification'
            AND json_extract(event_json, '$.raw.method') = 'item/completed'
            AND json_extract(event_json, '$.payload.data.item.type') = 'agentMessage'
            AND json_extract(event_json, '$.raw.payload.item.type') = 'agentMessage'
            AND octet_length(event_json -> '$.payload.detail') <= ${ASSISTANT_COMPLETION_MAX_BYTES}
            AND (event_json -> '$.payload.data.item.text') = (event_json -> '$.payload.detail')
            AND (event_json -> '$.raw.payload.item.text') = (event_json -> '$.payload.detail')
            AND (event_json -> '$.raw.payload.threadId') = (event_json -> '$.payload.data.threadId')
            AND (event_json -> '$.raw.payload.turnId') = (event_json -> '$.payload.data.turnId')
            AND (event_json -> '$.raw.payload.item.id') = (event_json -> '$.payload.data.item.id')
            AND (event_json -> '$.raw.payload.item.phase') IS (event_json -> '$.payload.data.item.phase')
            AND json_type(event_json, '$.payload.data.threadId') = 'text'
            AND json_type(event_json, '$.payload.data.turnId') = 'text'
            AND json_type(event_json, '$.payload.data.item.id') = 'text'
            AND octet_length(event_json -> '$.payload.data.threadId') <= 4096
            AND octet_length(event_json -> '$.payload.data.turnId') <= 4096
            AND octet_length(event_json -> '$.payload.data.item.id') <= 4096
          THEN json_object(
            'threadId', json_extract(event_json, '$.payload.data.threadId'),
            'turnId', json_extract(event_json, '$.payload.data.turnId'),
            'itemId', json_extract(event_json, '$.payload.data.item.id'),
            'phase', CASE
              WHEN json_extract(event_json, '$.payload.data.item.phase') IN ('commentary', 'partial_answer', 'final_answer')
              THEN json_extract(event_json, '$.payload.data.item.phase')
            END
          )
        END AS native
      FROM source
    ),
    routed AS MATERIALIZED (
      SELECT CASE WHEN routing_raw IS NULL THEN projected_json
        ELSE json_set(projected_json, '$.raw', json(routing_raw))
      END AS projected_json, native
      FROM projected
    )
    SELECT CASE WHEN octet_length(projected_json) <= ${ASSISTANT_COMPLETION_MAX_BYTES}
      THEN projected_json
    END AS "eventJson",
      json_extract(native, '$.threadId') AS "nativeThreadId",
      json_extract(native, '$.turnId') AS "nativeTurnId",
      json_extract(native, '$.itemId') AS "nativeItemId",
      json_extract(native, '$.phase') AS "nativePhase"
    FROM routed
  `.pipe(Effect.map((rows) => rows[0]));

/** Restore only the native evidence SQLite matched against the same exact detail. */
export function attachOversizedJournalProof(
  event: ProviderRuntimeEvent,
  projection: OversizedProjection,
): ProviderRuntimeEvent {
  const { nativeThreadId, nativeTurnId, nativeItemId, nativePhase } = projection;
  if (
    !isProviderAssistantCompletion(event) ||
    event.payload.detail === undefined ||
    nativeThreadId === null ||
    nativeTurnId === null ||
    nativeItemId === null
  ) {
    return event;
  }
  const native = {
    threadId: nativeThreadId,
    turnId: nativeTurnId,
    item: {
      type: "agentMessage",
      id: nativeItemId,
      phase: nativePhase,
      text: event.payload.detail,
    },
  };
  return {
    ...event,
    payload: { ...event.payload, data: native },
    raw: { source: "codex.app-server.notification", method: "item/completed", payload: native },
  };
}

export const hashOversizedJournalRow = Effect.fn("hashOversizedJournalRow")(function* (
  sql: SqlClient.SqlClient,
  ownerKey: string,
  cursor: number,
  encodedBytes: number,
) {
  const hash = Crypto.createHash("sha256");
  for (let offset = 0; offset < encodedBytes; offset += ASSISTANT_COMPLETION_MAX_BYTES) {
    const [row] = yield* sql<{ readonly chunk: Uint8Array }>`
      SELECT substr(CAST(event_json AS BLOB), ${offset + 1}, ${ASSISTANT_COMPLETION_MAX_BYTES}) AS chunk
      FROM provider_daemon_events
      WHERE owner_key = ${ownerKey} AND cursor = ${cursor}
        AND octet_length(event_json) = ${encodedBytes}
    `;
    const remaining = encodedBytes - offset;
    if (row?.chunk.byteLength !== Math.min(ASSISTANT_COMPLETION_MAX_BYTES, remaining)) {
      return undefined;
    }
    hash.update(row.chunk);
    yield* Effect.yieldNow;
  }
  return hash.digest("hex");
});

export function markOversizedJournalCompaction(
  event: ProviderRuntimeEvent,
  originalEncodedBytes: number,
  sha256: string,
): ProviderRuntimeEvent {
  if (isProviderAssistantCompletion(event) || isProviderAssistantTextDelta(event)) return event;
  const compaction = {
    version: 1 as const,
    originalEncodedBytes,
    compactedEncodedBytes: 0,
    sha256,
    truncatedStrings: event.compaction?.truncatedStrings ?? 0,
    omittedArrayItems: event.compaction?.omittedArrayItems ?? 0,
    omittedObjectKeys: (event.compaction?.omittedObjectKeys ?? 0) + 1,
    depthOmissions: event.compaction?.depthOmissions ?? 0,
  };
  const compacted = { ...event, compaction };
  let bytes = utf8ByteLength(JSON.stringify(compacted));
  while (bytes !== compaction.compactedEncodedBytes) {
    compaction.compactedEncodedBytes = bytes;
    bytes = utf8ByteLength(JSON.stringify(compacted));
  }
  return compacted;
}
