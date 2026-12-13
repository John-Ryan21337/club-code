import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { nativeCodexAssistantCompletionProof } from "../orchestration/providerAssistantCompletionText.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  readLegacyProviderTurnEvidence,
  type LegacyProviderTurnTarget,
} from "./LegacyProviderTurnEvidence.ts";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(ProviderRuntimeEvent));
const decodeEvent = Schema.decodeUnknownSync(ProviderRuntimeEvent);
const CREATED_AT = "2026-12-12T00:00:00.000Z";
const MAIN: LegacyProviderTurnTarget = {
  threadId: ThreadId.make('main "日本語"'),
  turnId: TurnId.make("main-turn"),
  provider: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex-custom"),
};
const CHILD: LegacyProviderTurnTarget = {
  ...MAIN,
  threadId: ThreadId.make("child"),
  turnId: TurnId.make("child-turn"),
};

function completedTurn(
  target: LegacyProviderTurnTarget,
  id: string,
  state: "completed" | "failed" | "interrupted" = "completed",
) {
  return decodeEvent({
    ...target,
    eventId: EventId.make(id),
    type: "turn.completed",
    createdAt: CREATED_AT,
    payload: { state },
  });
}

function completedAssistantItem(target: LegacyProviderTurnTarget, id: string, detail: string) {
  const nativePayload = {
    threadId: "native-thread-id",
    turnId: target.turnId,
    item: { id, type: "agentMessage", text: detail, phase: "final_answer" },
  };
  return decodeEvent({
    ...target,
    eventId: EventId.make(`completed-${id}`),
    itemId: id,
    type: "item.completed",
    createdAt: CREATED_AT,
    payload: { itemType: "assistant_message", status: "completed", detail, data: nativePayload },
    raw: {
      source: "codex.app-server.notification",
      method: "item/completed",
      payload: nativePayload,
    },
  });
}

function appendRow(
  sql: SqlClient.SqlClient,
  ownerKey: string,
  event: ProviderRuntimeEvent | string,
) {
  return sql<{ readonly cursor: number }>`
    INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
    VALUES (${ownerKey}, ${CREATED_AT}, ${typeof event === "string" ? event : encodeEvent(event)})
    RETURNING cursor
  `.pipe(Effect.map((rows) => rows[0]?.cursor));
}

describe("retained legacy provider turn evidence", () => {
  it("finds exact original event copies across both owner partitions and page boundaries", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const answer = completedAssistantItem(MAIN, "main-item", "  início\n日本語\n  fim  ");
        const terminal = completedTurn(MAIN, "main-terminal");
        const mainItemCursor = yield* appendRow(sql, "provider-daemon", answer);
        yield* appendRow(sql, "provider-supervisor", answer);
        const mainTerminalCursor = yield* appendRow(sql, "provider-supervisor", terminal);
        const childTerminal = completedTurn(CHILD, "child-terminal", "interrupted");
        yield* appendRow(sql, "provider-daemon", childTerminal);

        for (let index = 0; index < 12; index += 1) {
          yield* appendRow(
            sql,
            "provider-supervisor",
            completedAssistantItem(CHILD, `child-item-${index}`, `commentary ${index}`),
          );
        }

        const later = { ...MAIN, turnId: TurnId.make("newer-turn") };
        const older = { ...MAIN, turnId: TurnId.make("older-turn") };
        const otherInstance = { ...MAIN, providerInstanceId: ProviderInstanceId.make("other") };
        yield* appendRow(sql, "provider-supervisor", completedTurn(later, "newer-terminal"));
        yield* appendRow(sql, "provider-daemon", completedTurn(otherInstance, "other-terminal"));
        yield* appendRow(sql, "provider-daemon", "{bad row");
        yield* appendRow(sql, "foreign-owner", completedTurn(MAIN, "foreign-terminal", "failed"));

        const filler = {
          ...later,
          type: "item.completed",
          eventId: "command-output-noise",
          createdAt: CREATED_AT,
          payload: { itemType: "command_execution", status: "completed", detail: "stdout" },
        };
        yield* sql`
          WITH RECURSIVE fixtures(number) AS (
            SELECT 1 UNION ALL SELECT number + 1 FROM fixtures WHERE number < 260
          )
          INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
          SELECT 'provider-daemon', ${CREATED_AT}, ${JSON.stringify(filler)} FROM fixtures
        `;
        yield* appendRow(
          sql,
          "provider-daemon",
          JSON.stringify({
            ...filler,
            raw: "x".repeat(PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes),
          }),
        );

        const [main, child, absent] = yield* readLegacyProviderTurnEvidence(sql, [
          MAIN,
          CHILD,
          older,
        ]);
        expect(main).toEqual({
          target: MAIN,
          itemCompletions: [{ event: answer, ownerKey: "provider-daemon", cursor: mainItemCursor }],
          turnCompletion: {
            event: terminal,
            ownerKey: "provider-supervisor",
            cursor: mainTerminalCursor,
          },
          inconclusive: false,
        });
        expect(child?.itemCompletions).toHaveLength(12);
        expect(child?.turnCompletion?.event).toEqual(childTerminal);
        expect(child?.inconclusive).toBe(false);
        expect(absent).toEqual({
          target: older,
          itemCompletions: [],
          turnCompletion: undefined,
          inconclusive: false,
        });
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("rejects contradictory retained completions and isolates unrelated evidence", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* appendRow(sql, "provider-daemon", completedTurn(MAIN, "main-terminal"));
        yield* appendRow(
          sql,
          "provider-supervisor",
          completedTurn(MAIN, "main-terminal", "failed"),
        );
        const validChild = completedAssistantItem(CHILD, "child-item", "child response");
        yield* appendRow(sql, "provider-supervisor", validChild);

        const [main, child] = yield* readLegacyProviderTurnEvidence(sql, [MAIN, CHILD]);
        expect(main).toEqual({
          target: MAIN,
          itemCompletions: [],
          turnCompletion: undefined,
          inconclusive: true,
        });
        expect(child?.itemCompletions[0]?.event).toEqual(validChild);
        expect(child?.inconclusive).toBe(false);
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it("continues byte-limited pages to recover exact long finals", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const targets = [MAIN, CHILD, { ...MAIN, turnId: TurnId.make("third-turn") }];
        const fullText = `  Long answer\n${"a".repeat(300 * 1024)}\n日本語  `;
        const answers = targets.map((target, index) =>
          completedAssistantItem(target, `large-${index}`, fullText),
        );
        for (const answer of answers) yield* appendRow(sql, "provider-daemon", answer);

        const evidence = yield* readLegacyProviderTurnEvidence(sql, targets);
        expect(evidence.map((row) => row.inconclusive)).toEqual([false, false, false]);
        expect(evidence.flatMap((row) => row.itemCompletions.map(({ event }) => event))).toEqual(
          answers,
        );
        expect(
          evidence.map((row) =>
            row.itemCompletions.map(
              ({ event }) => nativeCodexAssistantCompletionProof(event)?.phase,
            ),
          ),
        ).toEqual([["final_answer"], ["final_answer"], ["final_answer"]]);
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
    );
  });
});
