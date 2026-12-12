import {
  ProviderRuntimeEvent,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
  type TurnId,
} from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import { ASSISTANT_COMPLETION_MAX_BYTES } from "@cafecode/shared/providerRuntimeEventCompaction";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

export interface LegacyProviderTurnTarget {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
}

const JOURNAL_OWNERS = [
  "provider-daemon",
  "provider-supervisor",
  "provider-projection-failure",
] as const;
type JournalOwner = (typeof JOURNAL_OWNERS)[number];

export interface LegacyProviderJournalEvidence<T extends ProviderRuntimeEvent> {
  readonly event: T;
  readonly ownerKey: JournalOwner;
  readonly cursor: number;
}

type AssistantItemCompletion = Extract<ProviderRuntimeEvent, { type: "item.completed" }>;
type TurnCompletion = Extract<ProviderRuntimeEvent, { type: "turn.completed" }>;

export interface LegacyProviderTurnEvidence {
  readonly target: LegacyProviderTurnTarget;
  readonly itemCompletions: ReadonlyArray<LegacyProviderJournalEvidence<AssistantItemCompletion>>;
  readonly turnCompletion: LegacyProviderJournalEvidence<TurnCompletion> | undefined;
  readonly inconclusive: boolean;
  readonly batchBudgetExhausted?: true;
}

const MAX_TARGETS = 128;
// The 50,000-row journals may temporarily exceed retention between prunes.
const MAX_ROWS_PER_OWNER = 60_000;
const PAGE_ROWS = PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords;
const PAGE_BYTES = PROVIDER_PIPELINE_POLICY.daemonReplayPageBytes;
const MAX_TURN_COMPLETION_BYTES = PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes;
const PAGE_MATCHES = Math.floor(PAGE_BYTES / MAX_TURN_COMPLETION_BYTES);
const MAX_TURN_BYTES = 2 * ASSISTANT_COMPLETION_MAX_BYTES;
const MAX_BATCH_BYTES = 4 * MAX_TURN_BYTES;
export const LEGACY_PROVIDER_EVIDENCE_FALLBACK_BATCH_SIZE = Math.floor(
  MAX_BATCH_BYTES / MAX_TURN_BYTES,
);
const MAX_ITEMS_PER_TURN = 64;

const decodeEvent = Schema.decodeUnknownExit(Schema.fromJsonString(ProviderRuntimeEvent));

function targetKey(threadId: string, turnId: string, provider: string, instanceId: string): string {
  return JSON.stringify([threadId, turnId, provider, instanceId]);
}

function keyForTarget(target: LegacyProviderTurnTarget): string {
  return targetKey(target.threadId, target.turnId, target.provider, target.providerInstanceId);
}

interface JournalPageRow {
  readonly cursor: number | null;
  readonly eventJson: string | null;
  readonly encodedBytes: number;
  readonly targetKey: string | null;
  readonly visited: number | null;
  readonly remaining: number | null;
}

function readJournalPage(
  sql: SqlClient.SqlClient,
  owner: JournalOwner,
  beforeCursor: number,
  limit: number,
  keys: string,
) {
  const source = sql(
    owner === "provider-projection-failure"
      ? "provider_projection_failures"
      : "provider_daemon_events",
  );
  return sql<JournalPageRow>`
    WITH page AS MATERIALIZED (
      SELECT cursor
      FROM ${source}
      WHERE owner_key = ${owner} AND cursor < ${beforeCursor}
      ORDER BY cursor DESC
      LIMIT ${limit}
    ),
    candidates AS MATERIALIZED (
      SELECT page.cursor, octet_length(journal.event_json) AS "encodedBytes",
        CASE WHEN octet_length(journal.event_json) <= ${ASSISTANT_COMPLETION_MAX_BYTES} THEN
          CASE WHEN (
            instr(journal.event_json, '"turn.completed"') > 0 OR
            instr(journal.event_json, '"assistant_message"') > 0
          ) AND json_valid(journal.event_json) THEN
            CASE WHEN (json_extract(journal.event_json, '$.type') = 'turn.completed'
                        AND octet_length(journal.event_json) <= ${MAX_TURN_COMPLETION_BYTES})
              OR (json_extract(journal.event_json, '$.type') = 'item.completed'
                  AND json_extract(journal.event_json, '$.payload.itemType') = 'assistant_message') THEN
              json_array(
                json_extract(journal.event_json, '$.threadId'),
                json_extract(journal.event_json, '$.turnId'),
                json_extract(journal.event_json, '$.provider'),
                json_extract(journal.event_json, '$.providerInstanceId')
              )
            END
          END
        END AS "targetKey"
      FROM page
      JOIN ${source} journal ON journal.cursor = page.cursor AND journal.owner_key = ${owner}
    ),
    ordered_matches AS MATERIALIZED (
      SELECT cursor, "targetKey", "encodedBytes",
        SUM("encodedBytes") OVER (ORDER BY cursor DESC ROWS UNBOUNDED PRECEDING) AS "pageBytes"
      FROM candidates
      WHERE "targetKey" IN (SELECT value FROM json_each(${keys}))
      ORDER BY cursor DESC
      LIMIT ${PAGE_MATCHES + 1}
    ),
    matches AS MATERIALIZED (
      SELECT cursor, "targetKey", "encodedBytes"
      FROM ordered_matches
      WHERE "pageBytes" <= ${PAGE_BYTES}
      ORDER BY cursor DESC
      LIMIT ${PAGE_MATCHES}
    ),
    boundary AS (
      SELECT CASE WHEN COUNT(*) < (SELECT COUNT(*) FROM ordered_matches) THEN MIN(cursor)
                  ELSE (SELECT MIN(cursor) FROM page) END AS cursor
      FROM matches
    )
    SELECT matches.cursor, journal.event_json AS "eventJson",
      "encodedBytes", "targetKey", NULL AS visited, NULL AS remaining
    FROM matches
    JOIN ${source} journal ON journal.cursor = matches.cursor AND journal.owner_key = ${owner}
    UNION ALL
    SELECT cursor, NULL, 0, NULL,
      (SELECT COUNT(*) FROM page WHERE page.cursor >= boundary.cursor),
      (SELECT COUNT(*) FROM page WHERE page.cursor < boundary.cursor)
    FROM boundary
  `;
}

interface CollectedEvidence {
  readonly itemCompletions: Map<string, LegacyProviderJournalEvidence<AssistantItemCompletion>>;
  turnCompletion: LegacyProviderJournalEvidence<TurnCompletion> | undefined;
  bytes: number;
  inconclusive: boolean;
  batchBudgetExhausted: boolean;
}

function makeCollector(): CollectedEvidence {
  return {
    itemCompletions: new Map(),
    turnCompletion: undefined,
    bytes: 0,
    inconclusive: false,
    batchBudgetExhausted: false,
  };
}

/**
 * Read original retained completions in a cold reconciliation pass. The fixed journal owners
 * are Club-owned durable state. Per-owner cursors identify the source rows and are never used
 * as ingestion cursors here. Callers still check the current exact routing and completion proof
 * before changing a projection.
 */
export function readLegacyProviderTurnEvidence(
  sql: SqlClient.SqlClient,
  targets: ReadonlyArray<LegacyProviderTurnTarget>,
) {
  return Effect.gen(function* () {
    if (targets.length === 0) return [];

    const byKey = new Map<string, CollectedEvidence>();
    for (const target of targets.slice(0, MAX_TARGETS)) {
      const key = keyForTarget(target);
      if (!byKey.has(key)) byKey.set(key, makeCollector());
    }
    const keys = JSON.stringify(Array.from(byKey.keys()));
    const seenEvents = new Map<
      string,
      { readonly owner: CollectedEvidence; readonly json: string }
    >();
    let retainedBytes = 0;

    for (const ownerKey of JOURNAL_OWNERS) {
      let beforeCursor = Number.MAX_SAFE_INTEGER;
      let visited = 0;
      while (visited < MAX_ROWS_PER_OWNER) {
        const rows = yield* readJournalPage(
          sql,
          ownerKey,
          beforeCursor,
          Math.min(PAGE_ROWS, MAX_ROWS_PER_OWNER - visited),
          keys,
        );
        const boundary = rows.find((row) => row.eventJson === null);
        if (boundary?.cursor == null || boundary.visited == null || boundary.visited <= 0) break;
        beforeCursor = boundary.cursor;
        visited += boundary.visited;

        for (const row of rows) {
          if (row.eventJson === null || row.cursor === null || row.targetKey === null) continue;
          const result = byKey.get(row.targetKey);
          if (result === undefined || result.inconclusive || result.batchBudgetExhausted) continue;
          const decoded = decodeEvent(row.eventJson);
          if (Exit.isFailure(decoded)) {
            result.inconclusive = true;
            continue;
          }
          const event = decoded.value;
          if (
            event.turnId === undefined ||
            event.providerInstanceId === undefined ||
            targetKey(event.threadId, event.turnId, event.provider, event.providerInstanceId) !==
              row.targetKey
          ) {
            result.inconclusive = true;
            continue;
          }
          const previous = seenEvents.get(event.eventId);
          if (previous !== undefined) {
            if (previous.owner !== result || previous.json !== row.eventJson) {
              previous.owner.inconclusive = true;
              result.inconclusive = true;
            }
            continue;
          }
          if (result.bytes + row.encodedBytes > MAX_TURN_BYTES) {
            result.inconclusive = true;
            continue;
          }
          if (retainedBytes + row.encodedBytes > MAX_BATCH_BYTES) {
            result.batchBudgetExhausted = true;
            continue;
          }
          if (event.type === "turn.completed" && result.turnCompletion === undefined) {
            result.turnCompletion = { event, ownerKey, cursor: row.cursor };
          } else if (
            event.type === "item.completed" &&
            event.payload.itemType === "assistant_message" &&
            event.itemId !== undefined &&
            !result.itemCompletions.has(event.itemId) &&
            result.itemCompletions.size < MAX_ITEMS_PER_TURN
          ) {
            result.itemCompletions.set(event.itemId, { event, ownerKey, cursor: row.cursor });
          } else {
            // Multiple distinct terminal records for the same turn or item require more proof.
            result.inconclusive = true;
            continue;
          }
          result.bytes += row.encodedBytes;
          retainedBytes += row.encodedBytes;
          seenEvents.set(event.eventId, { owner: result, json: row.eventJson });
        }
        if (boundary.visited < PAGE_ROWS && boundary.remaining === 0) break;
        // Give queued provider writes an opportunity to run between pages.
        yield* Effect.sleep("1 millis");
      }
      if (visited === MAX_ROWS_PER_OWNER) {
        for (const result of byKey.values()) result.inconclusive = true;
      }
    }

    return targets.map((target): LegacyProviderTurnEvidence => {
      const result = byKey.get(keyForTarget(target));
      if (result === undefined || result.inconclusive) {
        return { target, itemCompletions: [], turnCompletion: undefined, inconclusive: true };
      }
      if (result.batchBudgetExhausted) {
        return {
          target,
          itemCompletions: [],
          turnCompletion: undefined,
          inconclusive: true,
          batchBudgetExhausted: true,
        };
      }
      return {
        target,
        itemCompletions: Array.from(result.itemCompletions.values()).sort(
          (left, right) =>
            left.event.createdAt.localeCompare(right.event.createdAt) ||
            left.ownerKey.localeCompare(right.ownerKey) ||
            left.cursor - right.cursor,
        ),
        turnCompletion: result.turnCompletion,
        inconclusive: false,
      };
    });
  });
}
