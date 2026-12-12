import { createHash } from "node:crypto";
import {
  CommandId,
  MessageId,
  ProviderDriverKind,
  type OrchestrationThreadShell,
  type ProviderSession,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  LEGACY_PROVIDER_EVIDENCE_FALLBACK_BATCH_SIZE,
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

const RECOVERY_BATCH_SIZE = 128;
const RECOVERY_TICK_MS = 2_000;
// Journal startup maintenance waits 5 seconds before normalizing historical rows.
const NORMALIZATION_RECHECK_TICK = 3;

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

function inventoryState(
  target: LegacyProviderTurnTarget,
  sessions: ReadonlyArray<ProviderSession>,
) {
  let active = false;
  for (const session of sessions) {
    if (session.threadId !== target.threadId) continue;
    if (
      session.provider !== target.provider ||
      session.providerInstanceId !== target.providerInstanceId
    )
      return "changed";
    if (
      session.status === "running" ||
      session.status === "connecting" ||
      session.activeTurnId != null
    )
      active = true;
  }
  return active ? "active" : "idle";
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

  const collectTargets = Effect.gen(function* () {
    const snapshot = yield* snapshots.getShellSnapshot();
    const running: LegacyProviderTurnTarget[] = [];
    const completed: LegacyProviderTurnTarget[] = [];
    for (const thread of snapshot.threads) {
      const target = candidate(thread);
      if (target) (thread.session?.status === "running" ? running : completed).push(target);
    }
    return running.concat(completed);
  });

  const repairTargets = Effect.fnUntraced(function* (
    targets: ReadonlyArray<LegacyProviderTurnTarget>,
    startup: boolean,
  ) {
    const evidence = yield* readLegacyProviderTurnEvidence(sql, targets);
    const retry: LegacyProviderTurnTarget[] = [];
    const overBudget: LegacyProviderTurnTarget[] = [];
    const earlyUnproven: LegacyProviderTurnTarget[] = [];
    let inventoryUnavailable = false;
    for (const row of evidence) {
      const { target, turnCompletion } = row;
      let retryTarget = false;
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
        if (inventoryUnavailable) {
          retryTarget = true;
          return;
        }
        const inventory = yield* provider.listSessionsInventory();
        inventoryUnavailable = !inventory.available;
        // An absent process alone is never terminal evidence. Any active,
        // connecting or differently bound successor vetoes the old record.
        const state = inventoryState(target, inventory.sessions);
        retryTarget = inventoryUnavailable || state === "active";
        if (!retryTarget && state === "idle") return current;
      });
      if (row.inconclusive) {
        if (row.batchBudgetExhausted) {
          overBudget.push(target);
          continue;
        }
        if (startup) earlyUnproven.push(target);
        recordProviderRuntimeIngestionRecovery("inconclusive");
        continue;
      }
      if (!turnCompletion && row.itemCompletions.length === 0) {
        if (startup) earlyUnproven.push(target);
        continue;
      }
      let attempted = false;
      const applied = yield* Effect.gen(function* () {
        let repaired = false;
        const current = yield* readTarget;
        if (!current?.session || !current.latestTurn) return false;
        if (current.latestTurn.state === "running" && !turnCompletion) {
          if (startup) earlyUnproven.push(target);
          return false;
        }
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
          if (error._tag !== "OrchestrationCommandInvariantError") retryTarget = true;
          return Effect.succeed(false);
        }),
      );
      if (applied) recordProviderRuntimeIngestionRecovery("succeeded");
      else if (attempted) recordProviderRuntimeIngestionRecovery("inconclusive");
      if (retryTarget) retry.push(target);
    }
    return { retry, overBudget, earlyUnproven };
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
      // Hold only identities across ticks. Refresh the shell once for a new
      // gap, and let exact provider inventory wake blocked targets separately.
      let targets: ReadonlyArray<LegacyProviderTurnTarget> = [];
      let offset = 0;
      let tick = 0;
      let retryAt = 0;
      let unavailable = 0;
      let startupGap = (origin?.oldest ?? 0) > ack + 1;
      let retryAfterPage = false;
      let preferInventory = true;
      const blocked = new Map<ThreadId, LegacyProviderTurnTarget>();
      const budgetDeferred = new Map<ThreadId, LegacyProviderTurnTarget>();
      const normalizationDeferred = new Map<ThreadId, LegacyProviderTurnTarget>();
      const repairPage = Effect.fnUntraced(function* (
        page: ReadonlyArray<LegacyProviderTurnTarget>,
        startup = false,
      ) {
        for (const target of page) blocked.delete(target.threadId);
        const result = yield* repairTargets(page, startup).pipe(
          Effect.catch(() => {
            recordProviderRuntimeIngestionRecovery("inconclusive");
            return Effect.succeed({ retry: page, overBudget: [], earlyUnproven: [] });
          }),
        );
        for (const target of result.retry) blocked.set(target.threadId, target);
        for (const target of result.overBudget) budgetDeferred.set(target.threadId, target);
        for (const target of result.earlyUnproven)
          normalizationDeferred.set(target.threadId, target);
      });

      while (true) {
        yield* Effect.sleep(RECOVERY_TICK_MS);
        tick++;
        pending = takeGap() || pending;
        if (Math.max(ack, readProgress()) < boundary) continue;

        const retryTurn = retryAfterPage || (!pending && offset === targets.length);
        const canRetryInventory = blocked.size > 0 && tick >= retryAt;
        const evidenceRetry =
          budgetDeferred.size > 0
            ? budgetDeferred
            : tick >= NORMALIZATION_RECHECK_TICK && normalizationDeferred.size > 0
              ? normalizationDeferred
              : undefined;
        if (retryTurn && evidenceRetry && (!canRetryInventory || !preferInventory)) {
          retryAfterPage = false;
          preferInventory = true;
          const pageSize =
            evidenceRetry === budgetDeferred
              ? LEGACY_PROVIDER_EVIDENCE_FALLBACK_BATCH_SIZE
              : RECOVERY_BATCH_SIZE;
          const page = Array.from(evidenceRetry.values().take(pageSize));
          for (const target of page) evidenceRetry.delete(target.threadId);
          yield* repairPage(page);
          continue;
        }

        if (retryTurn && canRetryInventory) {
          retryAfterPage = false;
          preferInventory = false;
          const inventory = yield* provider.listSessionsInventory();
          if (!inventory.available) {
            unavailable++;
            retryAt = tick + Math.min(150, 2 ** Math.min(unavailable, 8));
            recordProviderRuntimeIngestionRecovery("inconclusive");
            continue;
          }
          unavailable = 0;
          retryAt = tick + 2;
          const page = Array.from(blocked.values().take(RECOVERY_BATCH_SIZE));
          const ready: LegacyProviderTurnTarget[] = [];
          for (const target of page) {
            blocked.delete(target.threadId);
            const state = inventoryState(target, inventory.sessions);
            if (state === "active") blocked.set(target.threadId, target);
            if (state === "idle") ready.push(target);
          }
          if (ready.length > 0) yield* repairPage(ready);
          continue;
        }

        if (offset === targets.length && pending) {
          const collected = yield* collectTargets.pipe(Effect.option);
          if (Option.isNone(collected)) {
            recordProviderRuntimeIngestionRecovery("inconclusive");
            continue;
          }
          if (startupGap) recordProviderRuntimeIngestionGapSuspected();
          startupGap = false;
          pending = false;
          targets = collected.value;
          offset = 0;
        }
        if (offset === targets.length) continue;
        yield* repairPage(
          targets.slice(offset, offset + RECOVERY_BATCH_SIZE),
          tick < NORMALIZATION_RECHECK_TICK,
        );
        offset = Math.min(targets.length, offset + RECOVERY_BATCH_SIZE);
        retryAfterPage = true;
        if (offset === targets.length) {
          targets = [];
          offset = 0;
        }
      }
    });
  return { monitor, collectTargets, repairTargets };
});
