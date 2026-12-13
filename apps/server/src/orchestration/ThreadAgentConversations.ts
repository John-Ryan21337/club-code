import {
  AGENT_CONVERSATION_PAGE_SIZE as PAGE_SIZE,
  AGENT_CONVERSATION_LABEL_LIMIT as MAX_LABEL_LENGTH,
  AGENT_CONVERSATION_ENTRY_LIMIT as MAX_ENTRY_LENGTH,
  type AgentConversationCursor,
  type AgentConversationEntry,
  type AgentConversationSummary,
  type GetThreadAgentConversationsInput,
  type GetThreadAgentConversationsResult,
  type TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { toPersistenceSqlError, type ProjectionRepositoryError } from "../persistence/Errors.ts";

const ACTIVITY_SCAN_LIMIT = 256;

interface ConversationRow {
  readonly activityId: string;
  readonly createdAt: string;
}

interface CreationRow extends ConversationRow {
  readonly provider: AgentConversationSummary["provider"];
  readonly id: string;
  readonly label: string | null;
  readonly turnId: TurnId | null;
}

interface EntryRow extends ConversationRow {
  readonly kind: AgentConversationEntry["kind"];
  readonly text: string | null;
}

function nextCursor(rows: ReadonlyArray<ConversationRow>): AgentConversationCursor | null {
  const row = rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1] : undefined;
  return row ? { createdAt: row.createdAt, activityId: row.activityId } : null;
}

function visibleText(text: unknown, limit: number): string | undefined {
  if (typeof text !== "string") return undefined;
  const value = text.trim();
  if (!value) return undefined;
  if (value.length <= limit) return value.toWellFormed();
  const clipped = value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "");
  return clipped.toWellFormed() + "…";
}

function codexLabel(path: string | null): string {
  return visibleText(path?.split("/").findLast(Boolean) ?? null, MAX_LABEL_LENGTH) ?? "Codex agent";
}

export function makeThreadAgentConversationQuery(sql: SqlClient.SqlClient) {
  // These activity rows are created by provider ingestion. In particular, a
  // collaboration update or a summary that names an agent cannot create a group.
  const findScanFloor = (input: GetThreadAgentConversationsInput, kinds: readonly string[]) =>
    Effect.gen(function* () {
      const before = input.before;
      const pageFilter = before
        ? sql` AND (created_at, activity_id) < (${before.createdAt}, ${before.activityId})`
        : sql``;
      const caps = yield* Effect.forEach(
        kinds,
        (kind) =>
          sql<ConversationRow>`
          SELECT created_at AS "createdAt", activity_id AS "activityId"
          FROM projection_thread_activities
          WHERE thread_id = ${input.threadId} AND kind = ${kind}
            ${pageFilter}
          ORDER BY created_at DESC, activity_id DESC
          LIMIT 2 OFFSET ${ACTIVITY_SCAN_LIMIT - 1}
        `,
      );
      const floors = caps.flatMap((rows) => (rows.length === 2 && rows[0] ? [rows[0]] : []));
      // Stop at the first exhausted scan window so the next page can resume
      // every kind without skipping older creations or replies.
      return floors.reduce<AgentConversationCursor | null>((latest, floor) => {
        if (
          !latest ||
          floor.createdAt > latest.createdAt ||
          (floor.createdAt === latest.createdAt && floor.activityId > latest.activityId)
        ) {
          return floor;
        }
        return latest;
      }, null);
    });

  function filters(input: GetThreadAgentConversationsInput, floor: AgentConversationCursor | null) {
    const before = input.before;
    const upper = before
      ? sql`AND (activity.created_at, activity.activity_id) < (${before.createdAt}, ${before.activityId})`
      : sql``;
    const lower = floor
      ? sql`AND (activity.created_at, activity.activity_id) >= (${floor.createdAt}, ${floor.activityId})`
      : sql``;
    return sql`${upper} ${lower}`;
  }

  const creationRows = (
    input: GetThreadAgentConversationsInput,
    floor: AgentConversationCursor | null,
  ) => {
    const pageFilter = filters(input, floor);
    const proofFilter = input.child
      ? sql`AND activity.activity_id = ${input.child.activityId}`
      : sql``;
    const claudeFilter = input.child
      ? sql` AND json_extract(activity.payload_json, '$.taskId') = ${input.child.id}`
      : sql``;
    const codexV2Filter = input.child
      ? sql` AND json_extract(activity.payload_json, '$.data.item.agentThreadId') = ${input.child.id}`
      : sql``;
    const codexV1Filter = input.child
      ? sql` AND json_extract(activity.payload_json, '$.data.item.receiverThreadIds[0]') = ${input.child.id}`
      : sql``;
    const limit = input.child ? 1 : PAGE_SIZE + 1;

    const claude = sql`
      SELECT activity.activity_id AS "activityId", activity.created_at AS "createdAt", activity.turn_id AS "turnId",
             'claudeAgent' AS provider, json_extract(activity.payload_json, '$.taskId') AS id,
             substr(json_extract(activity.payload_json, '$.detail'), 1, ${MAX_LABEL_LENGTH + 1}) AS label
      FROM projection_thread_activities activity
      WHERE activity.thread_id = ${input.threadId} AND activity.kind = 'task.started'
        AND json_extract(activity.payload_json, '$.taskType') IN ('local_agent', 'agent', 'subagent')
        AND json_extract(activity.payload_json, '$.observed.providerObserved') = 1
        AND json_extract(activity.payload_json, '$.observed.activityType') = 'agent'
        AND json_extract(activity.payload_json, '$.observed.toolId') = json_extract(activity.payload_json, '$.taskId')
        ${claudeFilter} ${pageFilter} ${proofFilter}
      ORDER BY activity.created_at DESC, activity.activity_id DESC
      LIMIT ${limit}
    `;
    const codexV2 = sql`
      SELECT activity.activity_id AS "activityId", activity.created_at AS "createdAt", activity.turn_id AS "turnId",
             'codex' AS provider, json_extract(activity.payload_json, '$.data.item.agentThreadId') AS id,
             substr(json_extract(activity.payload_json, '$.data.item.agentPath'), 1, ${MAX_LABEL_LENGTH + 1}) AS label
      FROM projection_thread_activities activity
      WHERE activity.thread_id = ${input.threadId} AND activity.kind = 'tool.completed'
        AND json_extract(activity.payload_json, '$.itemType') = 'collab_agent_tool_call'
        AND json_extract(activity.payload_json, '$.data.item.type') = 'subAgentActivity'
        AND json_extract(activity.payload_json, '$.data.item.kind') = 'started'
        AND rtrim(trim(json_extract(activity.payload_json, '$.data.item.agentPath')), '/') NOT IN ('root', '/root', '')
        AND json_extract(activity.payload_json, '$.data.item.agentThreadId') IS NOT NULL
        AND json_extract(activity.payload_json, '$.data.item.agentThreadId') IS NOT json_extract(activity.payload_json, '$.data.threadId')
        ${codexV2Filter} ${pageFilter} ${proofFilter}
      ORDER BY activity.created_at DESC, activity.activity_id DESC
      LIMIT ${limit}
    `;
    const codexV1 = sql`
      SELECT activity.activity_id AS "activityId", activity.created_at AS "createdAt", activity.turn_id AS "turnId",
             'codex' AS provider, json_extract(activity.payload_json, '$.data.item.receiverThreadIds[0]') AS id, NULL AS label
      FROM projection_thread_activities activity
      WHERE activity.thread_id = ${input.threadId} AND activity.kind = 'tool.completed'
        AND json_extract(activity.payload_json, '$.itemType') = 'collab_agent_tool_call'
        AND json_extract(activity.payload_json, '$.data.item.type') = 'collabAgentToolCall'
        AND json_extract(activity.payload_json, '$.data.item.tool') = 'spawnAgent'
        AND json_extract(activity.payload_json, '$.data.item.status') = 'completed'
        AND json_array_length(activity.payload_json, '$.data.item.receiverThreadIds') = 1
        AND json_extract(activity.payload_json, '$.data.item.receiverThreadIds[0]') <> json_extract(activity.payload_json, '$.data.item.senderThreadId')
        ${codexV1Filter} ${pageFilter} ${proofFilter}
      ORDER BY activity.created_at DESC, activity.activity_id DESC
      LIMIT ${limit}
    `;

    if (input.child?.provider === "claudeAgent") {
      return sql<CreationRow>`SELECT * FROM (${claude})`;
    }
    return sql<CreationRow>`
      SELECT * FROM (${codexV2})
      UNION ALL SELECT * FROM (${codexV1})
      ${input.child ? sql`` : sql` UNION ALL SELECT * FROM (${claude})`}
      ORDER BY "createdAt" DESC, "activityId" DESC
      LIMIT ${limit}
    `;
  };

  const entries = (
    input: GetThreadAgentConversationsInput,
    child: NonNullable<GetThreadAgentConversationsInput["child"]>,
    floor: AgentConversationCursor | null,
  ) => {
    const pageFilter = filters(input, floor);
    if (child.provider === "claudeAgent") {
      return sql<EntryRow>`
        SELECT activity.activity_id AS "activityId", activity.created_at AS "createdAt",
               CASE
                 WHEN activity.kind = 'task.progress' THEN 'progress'
                 WHEN json_extract(activity.payload_json, '$.status') = 'failed' THEN 'failed'
                 WHEN json_extract(activity.payload_json, '$.status') = 'stopped' THEN 'stopped'
                 ELSE 'completed'
               END AS kind,
               substr(json_extract(activity.payload_json, '$.detail'), 1, ${MAX_ENTRY_LENGTH + 1}) AS text
        FROM projection_thread_activities activity
        WHERE activity.thread_id = ${input.threadId}
          AND activity.kind IN ('task.progress', 'task.completed')
          AND json_extract(activity.payload_json, '$.taskId') = ${child.id}
          ${pageFilter}
        ORDER BY activity.created_at DESC, activity.activity_id DESC
        LIMIT ${PAGE_SIZE + 1}
      `;
    }

    return sql<EntryRow>`
      WITH replies AS (
        SELECT activity.activity_id AS "activityId", activity.created_at AS "createdAt",
               'reply' AS kind, substr(message.text, 1, ${MAX_ENTRY_LENGTH + 1}) AS text
        FROM projection_thread_activities activity
        JOIN projection_thread_messages message
          ON message.message_id = json_extract(activity.payload_json, '$.messageId')
          AND message.thread_id = activity.thread_id
          AND message.turn_id = activity.turn_id
        WHERE activity.thread_id = ${input.threadId}
          AND activity.kind = 'agent.conversation.reply'
          AND json_extract(activity.payload_json, '$.childId') = ${child.id}
          AND message.role = 'assistant' AND message.is_streaming = 0
          ${pageFilter}
        ORDER BY activity.created_at DESC, activity.activity_id DESC
        LIMIT ${PAGE_SIZE + 1}
      ),
      lifecycle AS (
        SELECT activity.activity_id AS "activityId", activity.created_at AS "createdAt",
               CASE
                 WHEN json_extract(activity.payload_json, '$.data.item.kind') = 'interrupted'
                   OR state.value ->> '$.status' IN ('interrupted', 'shutdown') THEN 'stopped'
                 WHEN state.value ->> '$.status' = 'errored' THEN 'failed'
                 ELSE 'completed'
               END AS kind,
               substr(state.value ->> '$.message', 1, ${MAX_ENTRY_LENGTH + 1}) AS text
        FROM projection_thread_activities activity
        LEFT JOIN json_each(activity.payload_json, '$.data.item.agentsStates') state ON state.type = 'object' AND state.key = ${child.id}
        WHERE activity.thread_id = ${input.threadId} AND activity.kind = 'tool.completed'
          AND json_extract(activity.payload_json, '$.itemType') = 'collab_agent_tool_call'
          AND (
            (json_extract(activity.payload_json, '$.data.item.type') = 'subAgentActivity'
             AND json_extract(activity.payload_json, '$.data.item.agentThreadId') = ${child.id}
             AND json_extract(activity.payload_json, '$.data.item.kind') IN ('completed', 'interrupted'))
            OR
            (json_extract(activity.payload_json, '$.data.item.type') = 'collabAgentToolCall'
             AND state.value ->> '$.status' IN ('completed', 'errored', 'interrupted', 'shutdown'))
          )
          ${pageFilter}
        ORDER BY activity.created_at DESC, activity.activity_id DESC
        LIMIT ${PAGE_SIZE + 1}
      )
      SELECT * FROM replies UNION ALL SELECT * FROM lifecycle
      ORDER BY "createdAt" DESC, "activityId" DESC
      LIMIT ${PAGE_SIZE + 1}
    `;
  };

  // A saved environment has its own RPC connection and database. Check the
  // current physical project here in the same transaction as the history reads.
  return (
    input: GetThreadAgentConversationsInput,
  ): Effect.Effect<GetThreadAgentConversationsResult, ProjectionRepositoryError> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const scope = yield* sql`
        SELECT 1 FROM projection_threads thread
        JOIN projection_projects project ON project.project_id = thread.project_id
        WHERE thread.thread_id = ${input.threadId} AND project.project_id = ${input.projectId}
          AND thread.deleted_at IS NULL AND project.deleted_at IS NULL
      `;
          if (!scope.length) return { kind: "unavailable" as const };

          const child = input.child;
          if (child) {
            const creations = yield* creationRows(
              { projectId: input.projectId, threadId: input.threadId, child },
              null,
            );
            if (!creations.length) return { kind: "unavailable" as const };
            const floor = yield* findScanFloor(
              input,
              child.provider === "codex"
                ? ["agent.conversation.reply", "tool.completed"]
                : ["task.progress", "task.completed"],
            );
            const rows = yield* entries(input, child, floor);
            return {
              kind: "detail" as const,
              entries: rows.slice(0, PAGE_SIZE).map((row) => ({
                id: row.activityId,
                kind: row.kind,
                text: visibleText(row.text, MAX_ENTRY_LENGTH) ?? "",
                createdAt: row.createdAt,
              })),
              nextBefore: nextCursor(rows) ?? floor,
            };
          }

          const floor = yield* findScanFloor(input, ["tool.completed", "task.started"]);
          const creations = yield* creationRows(input, floor);
          const children: AgentConversationSummary[] = [];
          const seen = new Set<string>();
          for (const row of creations.slice(0, PAGE_SIZE)) {
            if (typeof row.id !== "string" || !/^[\w.:-]{1,256}$/u.test(row.id)) continue;
            const key = row.provider + ":" + row.id;
            if (seen.has(key)) continue;
            seen.add(key);
            children.push({
              provider: row.provider,
              id: row.id,
              activityId: row.activityId,
              label:
                row.provider === "codex"
                  ? codexLabel(row.label)
                  : (visibleText(row.label, MAX_LABEL_LENGTH) ?? "Claude agent"),
              startedAt: row.createdAt,
              turnId: row.turnId,
            });
          }
          return { kind: "list" as const, children, nextBefore: nextCursor(creations) ?? floor };
        }),
      )
      .pipe(Effect.mapError(toPersistenceSqlError("getThreadAgentConversations")));
}
