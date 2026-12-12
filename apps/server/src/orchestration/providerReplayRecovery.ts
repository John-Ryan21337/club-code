import { createHash } from "node:crypto";
import {
  CommandId,
  MessageId,
  ProviderDriverKind,
  type OrchestrationThreadShell,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  readLegacyProviderTurnEvidence,
  type LegacyProviderTurnTarget,
} from "../providerDaemon/LegacyProviderTurnEvidence.ts";
import {
  recordProviderRuntimeIngestionGapSuspected,
  recordProviderRuntimeIngestionRecovery,
} from "../providerDaemon/ProviderRuntimeIngestionProgress.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { selectHistoricalAssistantFinalText } from "./providerAssistantFinalTextReconciliation.ts";
import { buildTerminalSessionReconciliationCommand } from "./terminalSessionReconciliation.ts";

function candidate(thread: OrchestrationThreadShell): LegacyProviderTurnTarget | undefined {
  const session = thread.session;
  const turn = thread.latestTurn;
  if (
    !turn ||
    !session?.providerName ||
    !session.providerInstanceId ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    session.threadId !== thread.id ||
    (turn.state === "running"
      ? session.status !== "running" || session.activeTurnId !== turn.turnId
      : turn.state !== "completed" || session.status !== "ready" || session.activeTurnId !== null)
  )
    return;
  return {
    threadId: thread.id,
    turnId: turn.turnId,
    provider: ProviderDriverKind.make(session.providerName),
    providerInstanceId: session.providerInstanceId,
  };
}

// Legacy retention had no owner-specific tombstones. A numeric jump is merely
// a reason to look for corroboration, never proof that an event was lost.
// This reader cannot open a session, issue a prompt or call a provider tool.
export const makeProviderReplayRecovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshots = yield* ProjectionSnapshotQuery;
  const messages = yield* ProjectionThreadMessageRepository;
  const engine = yield* OrchestrationEngineService;
  const provider = yield* ProviderService;

  const sweep = Effect.gen(function* () {
    const snapshot = yield* snapshots.getShellSnapshot();
    const targets = snapshot.threads
      .filter((thread) => candidate(thread) !== undefined)
      .sort(
        (a, b) =>
          Number(b.session?.status === "running") - Number(a.session?.status === "running") ||
          b.updatedAt.localeCompare(a.updatedAt),
      )
      .slice(0, 128)
      .map((thread) => candidate(thread)!);
    if (targets.length === 0) return true;
    const evidence = yield* readLegacyProviderTurnEvidence(sql, targets);
    let retryInventory = false;
    for (const row of evidence) {
      const { target, turnCompletion } = row;
      const readTarget = Effect.gen(function* () {
        const current = Option.getOrUndefined(yield* snapshots.getThreadShellById(target.threadId));
        const verified = current && candidate(current);
        if (
          !verified ||
          verified.turnId !== target.turnId ||
          verified.provider !== target.provider ||
          verified.providerInstanceId !== target.providerInstanceId
        )
          return;
        return current;
      });
      // Read the provider inventory only for actual writes. Complete
      // projections with identical finals need no daemon round trip.
      const checkIdle = Effect.gen(function* () {
        const current = yield* readTarget;
        if (!current) return;
        const inventory = yield* provider.listSessionsInventory();
        if (!inventory.available) {
          retryInventory = true;
          return;
        }
        // An absent process alone is never terminal evidence. Any active,
        // connecting or differently bound successor vetoes the old record.
        if (
          inventory.sessions.some(
            (session) =>
              session.threadId === target.threadId &&
              (session.status === "running" ||
                session.status === "connecting" ||
                session.activeTurnId != null ||
                session.provider !== target.provider ||
                session.providerInstanceId !== target.providerInstanceId),
          )
        )
          return;
        return current;
      });
      if (row.inconclusive) {
        recordProviderRuntimeIngestionRecovery("inconclusive");
        continue;
      }
      if (!turnCompletion && row.itemCompletions.length === 0) continue;
      let attempted = false;
      const applied = yield* Effect.gen(function* () {
        let repaired = false;
        const current = yield* readTarget;
        if (!current?.session || !current.latestTurn) return false;
        if (current.latestTurn.state === "running" && !turnCompletion) return false;
        const cutoff = Date.parse(current.latestTurn.startedAt ?? current.latestTurn.requestedAt);
        const finals = row.itemCompletions.filter(
          ({ event }) =>
            event.itemId &&
            !event.providerRefs?.childProviderThreadId &&
            Date.parse(event.createdAt) >= cutoff,
        );
        for (const { event } of finals) {
          const messageId = MessageId.make("assistant:" + event.itemId);
          const stored = Option.getOrUndefined(
            yield* messages.getByThreadAndMessageId({
              threadId: target.threadId,
              messageId,
            }),
          );
          if (
            current.latestTurn.assistantMessageId &&
            current.latestTurn.assistantMessageId !== messageId
          ) {
            // Never move the turn's response pointer back over a successor.
            const successor = Option.getOrUndefined(
              yield* messages.getByThreadAndMessageId({
                threadId: target.threadId,
                messageId: current.latestTurn.assistantMessageId,
              }),
            );
            if (successor && Date.parse(successor.createdAt) >= Date.parse(event.createdAt))
              continue;
          }
          const split = yield* sql`SELECT 1 FROM projection_thread_messages
            WHERE thread_id=${target.threadId} AND turn_id=${target.turnId}
              AND role='assistant' AND instr(message_id,${messageId + ":segment:"})=1 LIMIT 1`;
          const selected = selectHistoricalAssistantFinalText({
            hasSplitSegments: split.length > 0,
            ...target,
            event,
            message: stored
              ? {
                  id: stored.messageId,
                  turnId: stored.turnId,
                  role: stored.role,
                  streaming: stored.isStreaming,
                  text: stored.text,
                }
              : undefined,
          });
          if (!selected || selected.messageId !== messageId) continue;
          attempted = true;
          if (!(yield* checkIdle)) return repaired;
          const key = createHash("sha256")
            .update(
              JSON.stringify([target, event.eventId, messageId, stored?.text, stored?.isStreaming]),
            )
            .digest("hex");
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("provider:retained-final:" + key),
            threadId: target.threadId,
            turnId: target.turnId,
            messageId,
            finalText: selected.finalText,
            createdAt: event.createdAt,
            expectedRepairSession: current.session,
            expectedAssistantProjection: stored
              ? { text: stored.text, streaming: stored.isStreaming }
              : null,
          });
          repaired = true;
        }
        if (turnCompletion && current.session.status === "running") {
          attempted = true;
          const fresh = yield* checkIdle;
          const command =
            fresh && buildTerminalSessionReconciliationCommand(fresh, turnCompletion.event);
          if (command) {
            yield* engine.dispatch(command);
            repaired = true;
          }
        }
        return repaired;
      }).pipe(
        Effect.catch((error) => {
          if (error._tag !== "OrchestrationCommandInvariantError") retryInventory = true;
          return Effect.succeed(false);
        }),
      );
      if (applied) recordProviderRuntimeIngestionRecovery("succeeded");
      else if (attempted && !retryInventory) recordProviderRuntimeIngestionRecovery("inconclusive");
      if (retryInventory) break;
    }
    return !retryInventory;
  });
  const monitor = (readProgress: () => number, takeGap: () => boolean) =>
    Effect.gen(function* () {
      const bounds = yield* sql<{
        oldest: number | null;
        newest: number | null;
        ack: number | null;
      }>`
      SELECT (SELECT cursor FROM provider_daemon_events WHERE owner_key='provider-daemon' ORDER BY cursor LIMIT 1) oldest,
      (SELECT cursor FROM provider_daemon_events WHERE owner_key='provider-daemon' ORDER BY cursor DESC LIMIT 1) newest,
      (SELECT last_applied_sequence FROM projection_state WHERE projector='provider-daemon-runtime-ingestion') ack`;
      const origin = bounds[0];
      const ack = origin?.ack ?? 0;
      // Inspect an older installation once even if a previous consumer persisted
      // progress beyond the lost range before this upgrade.
      let pending =
        (origin?.oldest ?? 0) > 1 ||
        !!(yield* sql`
      SELECT 1 FROM provider_daemon_events
      WHERE owner_key='provider-supervisor'
      UNION ALL SELECT 1 FROM provider_projection_failures LIMIT 1
    `).length;
      const boundary = origin?.newest ?? 0;
      let nextTry = 0;
      let failures = 0;
      while (true) {
        yield* Effect.sleep(2_000);
        pending = takeGap() || pending;
        if (!pending || Math.max(ack, readProgress()) < boundary) continue;
        if (nextTry-- > 0) continue;
        if ((origin?.oldest ?? 0) > ack + 1 && failures === 0)
          recordProviderRuntimeIngestionGapSuspected();
        const done = yield* sweep.pipe(Effect.catch(() => Effect.succeed(false)));
        pending = !done;
        if (!done) {
          failures++;
          nextTry = Math.min(150, 2 ** Math.min(failures, 8));
          recordProviderRuntimeIngestionRecovery("inconclusive");
        } else {
          failures = 0;
        }
      }
    });
  return { sweep, monitor };
});
