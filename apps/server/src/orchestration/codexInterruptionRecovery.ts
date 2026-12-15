import { createHash } from "node:crypto";
import {
  CodexSettings,
  EventId,
  ProviderDriverKind,
  type ProviderSession,
  ThreadId,
  type TurnId,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { readCodexRolloutInterruption } from "../provider/codexRolloutInterruption.ts";
import { deriveProviderInstanceConfigMap } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import { hasExitedProviderRuntimeOwner } from "../provider/providerRuntimeOwnerEvidence.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { recordProviderRuntimeIngestionRecovery } from "../providerDaemon/ProviderRuntimeIngestionProgress.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  codexRuntimeBindingRevision,
  hasCompetingCodexJournalChanges,
  hasCompetingCodexJournalHistory,
  readCodexInterruptionJournalEnd,
  readRunningCodexBinding,
} from "./codexInterruptionStorage.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import {
  buildTerminalSessionReconciliationCommand,
  canReconcileTerminalSession,
} from "./terminalSessionReconciliation.ts";

export interface CodexInterruptionRecoveryRequest {
  readonly command: NonNullable<ReturnType<typeof buildTerminalSessionReconciliationCommand>>;
  readonly sessionId: string;
  readonly runtimeRevision: string;
  readonly journalThrough: number;
  readonly isCaughtUp: () => boolean;
  readonly readNativeInterruption: Effect.Effect<string | undefined>;
}

const PAGE_SIZE = 8;
const RECOVERY_INTERVAL_MS = 15_000;
const SETTLEMENT_EVIDENCE_TIMEOUT = "1 second";
const PROVIDER = ProviderDriverKind.make("codex");
const decodeSettings = Schema.decodeUnknownExit(CodexSettings);
const decodeRuntimePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeCursor = Schema.decodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      threadId: Schema.String,
    }),
  ),
);

function isDetached(
  sessions: ReadonlyArray<ProviderSession>,
  threadId: ThreadId,
  sessionId: string,
) {
  return sessions.every((session) => {
    if (session.threadId === threadId) return false;
    if (session.provider !== PROVIDER || session.resumeCursor == null) return true;
    const cursor = session.resumeCursor;
    return typeof cursor !== "object" || !("threadId" in cursor) || cursor.threadId !== sessionId;
  });
}

export const makeCodexInterruptionRecovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshots = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const provider = yield* ProviderService;
  const settings = yield* ServerSettingsService;
  const path = yield* Path.Path;
  let afterThreadId = "";

  const recoverPage = Effect.gen(function* () {
    const rows = yield* sql<{ threadId: string }>`
      SELECT runtime.thread_id AS "threadId"
      FROM provider_session_runtime runtime
      JOIN projection_thread_sessions session ON session.thread_id = runtime.thread_id
      JOIN projection_threads thread ON thread.thread_id = runtime.thread_id
      WHERE runtime.status = 'running' AND runtime.provider_name = 'codex'
        AND session.status = 'running' AND session.provider_name = 'codex'
        AND runtime.provider_instance_id = session.provider_instance_id
        AND session.active_turn_id = thread.latest_turn_id
        AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
        AND thread.pending_approval_count = 0 AND thread.pending_user_input_count = 0
        AND runtime.thread_id > ${afterThreadId}
      ORDER BY runtime.thread_id
      LIMIT ${PAGE_SIZE}
    `;
    afterThreadId = rows.length === PAGE_SIZE ? (rows.at(-1)?.threadId ?? "") : "";
    if (!rows.length) return [];

    const observedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    const instances = deriveProviderInstanceConfigMap(yield* settings.getSettings);
    let inventory: { available: boolean; sessions: ReadonlyArray<ProviderSession> } | undefined;

    const commands = yield* Effect.forEach(rows, ({ threadId: rawId }) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(rawId);
        const binding = yield* readRunningCodexBinding(sql, threadId);
        if (!binding) return;
        const cursor = decodeCursor(binding.resumeCursor);
        if (Exit.isFailure(cursor)) return;
        const sessionId = cursor.value.threadId;
        const payload = decodeRuntimePayload(binding.runtimePayload);
        if (!hasExitedProviderRuntimeOwner(payload, observedAtMs)) return;
        inventory ??= yield* provider.listSessionsInventory();
        if (!inventory.available || !isDetached(inventory.sessions, threadId, sessionId)) return;
        const thread = Option.getOrUndefined(yield* snapshots.getThreadShellById(threadId));
        const turn = thread?.latestTurn;
        const session = thread?.session;
        if (
          !thread ||
          !session ||
          !turn ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          thread.hasPendingApprovals ||
          thread.hasPendingUserInput ||
          thread.manualFollowUpCount > 0 ||
          session.status !== "running" ||
          session.providerName !== "codex" ||
          session.providerInstanceId !== binding.providerInstanceId ||
          session.activeTurnId !== turn.turnId ||
          turn.state !== "running" ||
          turn.turnId !== payload.activeTurnId
        )
          return;

        const instance = instances[binding.providerInstanceId];
        if (instance?.driver !== PROVIDER) return;
        const config = decodeSettings(instance.config ?? {});
        if (Exit.isFailure(config) || !(instance.enabled ?? config.value.enabled)) return;
        // Club Code's auth overlays share the physical sessions directory
        // from this same layout. There is no need to materialize an overlay.
        const layout = yield* resolveCodexHomeLayout(config.value).pipe(
          Effect.provideService(Path.Path, path),
        );
        const readNativeInterruption = Effect.promise(() =>
          readCodexRolloutInterruption(layout.sharedHomePath, {
            sessionId,
            turnId: turn.turnId,
            observedAtMs,
            earliestMs: Math.max(
              Date.parse(turn.requestedAt),
              Date.parse(turn.startedAt ?? turn.requestedAt),
              Date.parse(session.updatedAt),
            ),
          }),
        );
        const completedAt = yield* readNativeInterruption;
        if (!completedAt) return;
        const target = {
          threadId,
          turnId: turn.turnId,
          provider: PROVIDER,
          providerInstanceId: binding.providerInstanceId,
        };
        const runtimeRevision = codexRuntimeBindingRevision(binding);
        const eventId = EventId.make(
          createHash("sha256")
            .update(
              JSON.stringify([
                "codex-rollout-interruption",
                target,
                sessionId,
                completedAt,
                runtimeRevision,
              ]),
            )
            .digest("hex"),
        );
        const command = buildTerminalSessionReconciliationCommand(thread, {
          ...target,
          type: "turn.completed",
          eventId,
          createdAt: completedAt,
          payload: { state: "interrupted" },
        });
        if (command)
          return {
            command,
            target: { ...target, completedAt },
            sessionId,
            runtimeRevision,
            readNativeInterruption,
          };
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    );
    return commands.filter((item) => item !== undefined);
  });

  // The ingestion worker owns the settlement step so the turn's last accepted
  // deltas become durable before a terminal projection can close the message.
  const settle = <E>(
    request: CodexInterruptionRecoveryRequest,
    flush: (threadId: ThreadId, turnId: TurnId) => Effect.Effect<boolean, E>,
  ) =>
    Effect.gen(function* () {
      const { command, sessionId, runtimeRevision, journalThrough } = request;
      if (!request.isCaughtUp()) return;
      const current = Option.getOrUndefined(
        yield* provider
          .listSessionsInventory()
          .pipe(Effect.timeoutOption(SETTLEMENT_EVIDENCE_TIMEOUT)),
      );
      if (!current?.available || !isDetached(current.sessions, command.threadId, sessionId)) return;
      const thread = Option.getOrUndefined(yield* snapshots.getThreadShellById(command.threadId));
      if (
        !thread ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.manualFollowUpCount > 0 ||
        !canReconcileTerminalSession(thread, command)
      )
        return;
      const binding = yield* readRunningCodexBinding(sql, command.threadId);
      if (!binding || codexRuntimeBindingRevision(binding) !== runtimeRevision) return;
      if (yield* hasCompetingCodexJournalChanges(sql, command, journalThrough)) return;
      if (!(yield* flush(command.threadId, command.turnId))) return;
      const nativeInterruption = Option.getOrUndefined(
        yield* request.readNativeInterruption.pipe(
          Effect.timeoutOption(SETTLEMENT_EVIDENCE_TIMEOUT),
        ),
      );
      if (nativeInterruption !== command.completedAt) return;
      const result = yield* engine
        .dispatch({
          ...command,
          expectedCodexInterruption: { runtimeRevision, journalThrough },
        })
        .pipe(Effect.exit);
      recordProviderRuntimeIngestionRecovery(Exit.isSuccess(result) ? "succeeded" : "inconclusive");
    });

  const monitor = (
    readProgress: () => number,
    enqueue: (request: CodexInterruptionRecoveryRequest) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const [startup] = yield* sql<{ boundary: number | null; ack: number | null }>`
      SELECT (SELECT MAX(cursor) FROM provider_daemon_events WHERE owner_key='provider-daemon') AS boundary,
        (SELECT last_applied_sequence FROM projection_state WHERE projector='provider-daemon-runtime-ingestion') AS ack
    `;
      let interval = 2_000;
      while (true) {
        yield* Effect.sleep(interval);
        const consumed = () => Math.max(startup?.ack ?? 0, readProgress());
        if (consumed() < (startup?.boundary ?? 0)) continue;
        for (const item of yield* recoverPage) {
          const { cursor: journalThrough, daemonCursor } =
            yield* readCodexInterruptionJournalEnd(sql);
          if (yield* hasCompetingCodexJournalHistory(sql, item.target, journalThrough)) continue;
          yield* enqueue({
            command: item.command,
            sessionId: item.sessionId,
            runtimeRevision: item.runtimeRevision,
            journalThrough,
            isCaughtUp: () => consumed() >= daemonCursor,
            readNativeInterruption: item.readNativeInterruption,
          });
        }
        interval = afterThreadId === "" ? RECOVERY_INTERVAL_MS : 2_000;
      }
    });
  return { monitor, settle };
});
