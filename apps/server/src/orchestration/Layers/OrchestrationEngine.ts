import type {
  OrchestrationEvent,
  OrchestrationReadModel,
  ProjectId,
  ThreadId,
} from "@cafecode/contracts";
import { OrchestrationCommand } from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  metricAttributes,
  orchestrationCommandAckDuration,
  orchestrationCommandsTotal,
  orchestrationCommandDuration,
} from "../../observability/Metrics.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { ProjectionThreadSessionRepositoryLive } from "../../persistence/Layers/ProjectionThreadSessions.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
  type OrchestrationProjectorDecodeError,
} from "../Errors.ts";
import {
  codexRuntimeBindingRevision,
  hasCompetingCodexJournalChanges,
  readRunningCodexBinding,
} from "../codexInterruptionStorage.ts";
import { hasExitedProviderRuntimeOwner } from "../../provider/providerRuntimeOwnerEvidence.ts";
import { decideOrchestrationCommand } from "../decider.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import {
  canReconcileTerminalSession,
  TERMINAL_OWNER_CHANGED,
} from "../terminalSessionReconciliation.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
const isOrchestrationCommandPreviouslyRejectedError = Schema.is(
  OrchestrationCommandPreviouslyRejectedError,
);
const isOrchestrationCommandInvariantError = Schema.is(OrchestrationCommandInvariantError);

interface CommandEnvelope {
  command: OrchestrationCommand;
  result: Deferred.Deferred<{ sequence: number }, OrchestrationDispatchError>;
  startedAtMs: number;
}

function commandToAggregateRef(command: OrchestrationCommand): {
  readonly aggregateKind: "project" | "thread";
  readonly aggregateId: ProjectId | ThreadId;
} {
  switch (command.type) {
    case "project.create":
    case "project.meta.update":
    case "project.delete":
      return {
        aggregateKind: "project",
        aggregateId: command.projectId,
      };
    case "thread.duplicate":
      return {
        aggregateKind: "thread",
        aggregateId: command.targetThreadId,
      };
    default:
      return {
        aggregateKind: "thread",
        aggregateId: command.threadId,
      };
  }
}

const makeOrchestrationEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* OrchestrationEventStore;
  const commandReceiptRepository = yield* OrchestrationCommandReceiptRepository;
  const projectionTurnRepository = yield* ProjectionTurnRepository;
  const projectionThreadRepository = yield* ProjectionThreadRepository;
  const projectionThreadSessionRepository = yield* ProjectionThreadSessionRepository;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  let commandReadModel = createEmptyReadModel(yield* nowIso);
  let projectionWriteInProgress = false;

  const commandQueue = yield* Queue.unbounded<CommandEnvelope>();
  const eventPubSub = yield* PubSub.unbounded<OrchestrationEvent>();
  const commandCounters = yield* Ref.make({
    acceptedCommandCount: 0,
    rejectedCommandCount: 0,
    failedCommandCount: 0,
  });

  const projectEventsOntoReadModel = (
    baseReadModel: OrchestrationReadModel,
    events: ReadonlyArray<OrchestrationEvent>,
  ): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError, never> =>
    Effect.gen(function* () {
      let nextReadModel = baseReadModel;
      for (const event of events) {
        nextReadModel = yield* projectEvent(nextReadModel, event);
      }
      return nextReadModel;
    });

  const processEnvelope = (envelope: CommandEnvelope): Effect.Effect<void> => {
    const dispatchStartSequence = commandReadModel.snapshotSequence;
    let processingStartedAtMs = 0;
    const aggregateRef = commandToAggregateRef(envelope.command);
    const baseMetricAttributes = {
      commandType: envelope.command.type,
      aggregateKind: aggregateRef.aggregateKind,
    } as const;
    const reconcileReadModelAfterDispatchFailure = Effect.gen(function* () {
      const persistedEvents = yield* Stream.runCollect(
        eventStore.readFromSequence(dispatchStartSequence),
      ).pipe(Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)));
      if (persistedEvents.length === 0) {
        return;
      }

      commandReadModel = yield* projectEventsOntoReadModel(commandReadModel, persistedEvents);

      for (const persistedEvent of persistedEvents) {
        yield* PubSub.publish(eventPubSub, persistedEvent);
      }
    });

    return Effect.exit(
      Effect.gen(function* () {
        processingStartedAtMs = yield* Clock.currentTimeMillis;
        yield* Effect.annotateCurrentSpan({
          "orchestration.command_id": envelope.command.commandId,
          "orchestration.command_type": envelope.command.type,
          "orchestration.aggregate_kind": aggregateRef.aggregateKind,
          "orchestration.aggregate_id": aggregateRef.aggregateId,
        });

        const existingReceipt = yield* commandReceiptRepository.getByCommandId({
          commandId: envelope.command.commandId,
        });
        if (Option.isSome(existingReceipt)) {
          if (existingReceipt.value.status === "accepted") {
            return {
              sequence: existingReceipt.value.resultSequence,
            };
          }
          return yield* new OrchestrationCommandPreviouslyRejectedError({
            commandId: envelope.command.commandId,
            detail: existingReceipt.value.error ?? "Previously rejected.",
          });
        }

        const eventBase = yield* decideOrchestrationCommand({
          command: envelope.command,
          readModel: commandReadModel,
        });
        const eventBases = Array.isArray(eventBase) ? eventBase : [eventBase];
        const committedCommand = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const command = envelope.command;
              if (command.type === "thread.session.reconcile-terminal") {
                const { threadId, turnId } = command;
                const [thread, session, turn, pending, deferredRequests] = yield* Effect.all([
                  projectionThreadRepository.getById({ threadId }),
                  projectionThreadSessionRepository.getByThreadId({ threadId }),
                  projectionTurnRepository.getByTurnId({ threadId, turnId }),
                  projectionTurnRepository.getPendingTurnStartByThreadId({ threadId }),
                  sql`SELECT 1 FROM provider_pending_activities WHERE thread_id=${threadId} LIMIT 1`,
                ]);
                if (
                  Option.isNone(thread) ||
                  thread.value.latestTurnId !== turnId ||
                  thread.value.archivedAt !== null ||
                  thread.value.deletedAt !== null ||
                  thread.value.pendingApprovalCount > 0 ||
                  thread.value.pendingUserInputCount > 0 ||
                  Option.isSome(pending) ||
                  deferredRequests.length > 0 ||
                  !canReconcileTerminalSession(
                    {
                      id: thread.value.threadId,
                      session: Option.getOrNull(session),
                      latestTurn: Option.getOrNull(turn),
                    },
                    command,
                  )
                ) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The running turn changed or has pending work.",
                  });
                }
                const recovery = command.expectedCodexInterruption;
                if (recovery) {
                  const [runtime, competing] = yield* Effect.all([
                    readRunningCodexBinding(sql, threadId),
                    sql`SELECT 1 FROM projection_thread_goals
                          WHERE thread_id = ${threadId} AND status = 'active'
                        UNION ALL SELECT 1 FROM provider_pending_plans
                          WHERE thread_id = ${threadId}
                        UNION ALL SELECT 1 FROM projection_turns
                          WHERE thread_id = ${threadId} AND turn_id IS NOT ${turnId}
                            AND state IN ('pending', 'running')
                        UNION ALL SELECT 1 FROM projection_thread_activities
                          WHERE thread_id = ${threadId} AND turn_id = ${turnId}
                            AND kind = 'runtime.error' AND summary = 'Provider safety block'
                        LIMIT 1`,
                  ]);
                  const observedAtMs = yield* Clock.currentTimeMillis;
                  if (
                    command.provider !== "codex" ||
                    command.state !== "interrupted" ||
                    thread.value.manualFollowUps.length > 0 ||
                    competing.length > 0 ||
                    !runtime ||
                    runtime.providerInstanceId !== command.providerInstanceId ||
                    codexRuntimeBindingRevision(runtime) !== recovery.runtimeRevision ||
                    !hasExitedProviderRuntimeOwner(
                      JSON.parse(runtime.runtimePayload),
                      observedAtMs,
                    ) ||
                    (yield* hasCompetingCodexJournalChanges(sql, command, recovery.journalThrough))
                  ) {
                    return yield* new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: TERMINAL_OWNER_CHANGED,
                    });
                  }
                  // The runtime row and the reconciliation event commit together.
                  // Keep the original resume cursor for the next explicit input.
                  yield* sql`
                    UPDATE provider_session_runtime
                    SET status = 'stopped', runtime_payload_json = json_set(runtime_payload_json,
                      '$.activeTurnId', NULL, '$.lastRuntimeEvent', 'codex.rollout-interruption',
                      '$.lastRuntimeEventAt', ${command.completedAt})
                    WHERE thread_id = ${threadId}
                  `;
                }
              }
              if (command.type === "thread.session.set" && command.expectedTerminalOwner) {
                // Finalizing buffered text can yield after the inventory check.
                // Compare ownership in the same transaction as the event append.
                const { threadId, expectedTerminalOwner } = command;
                const expected = expectedTerminalOwner.session;
                const owner = Option.getOrNull(
                  yield* projectionThreadSessionRepository.getByThreadId({ threadId }),
                );
                const thread = yield* projectionThreadRepository.getById({ threadId });
                if (
                  Option.isNone(thread) ||
                  thread.value.latestTurnId !== expectedTerminalOwner.latestTurnId ||
                  owner?.providerName !== expected?.providerName ||
                  (owner?.providerInstanceId ?? null) !== (expected?.providerInstanceId ?? null) ||
                  owner?.activeTurnId !== expected?.activeTurnId ||
                  owner?.runtimeMode !== expected?.runtimeMode ||
                  owner?.status !== expected?.status ||
                  owner?.updatedAt !== expected?.updatedAt
                ) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: TERMINAL_OWNER_CHANGED,
                  });
                }
              }
              if (command.type === "thread.session.set" && command.expectedPendingTurnStart) {
                const pending = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
                  threadId: command.threadId,
                });
                if (
                  Option.isNone(pending) ||
                  pending.value.messageId !== command.expectedPendingTurnStart.messageId ||
                  pending.value.requestedAt !== command.expectedPendingTurnStart.requestedAt
                ) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The pending turn start has changed.",
                  });
                }
              }
              if (
                command.type === "thread.message.assistant.complete" &&
                command.expectedAssistantProjection !== undefined
              ) {
                const expected = command.expectedAssistantProjection;
                const rows = yield* sql<{
                  threadId: string;
                  turnId: string | null;
                  role: string;
                  text: string;
                  streaming: number;
                }>`
                  SELECT thread_id AS threadId, turn_id AS turnId, role, text, is_streaming AS streaming
                  FROM projection_thread_messages WHERE thread_id = ${command.threadId} AND message_id = ${command.messageId} LIMIT 1
                `;
                const row = rows[0];
                if (
                  !command.turnId ||
                  (expected === null
                    ? row !== undefined
                    : !row ||
                      row.role !== "assistant" ||
                      row.threadId !== command.threadId ||
                      row.turnId !== command.turnId ||
                      row.text !== expected.text ||
                      Boolean(row.streaming) !== expected.streaming)
                ) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The assistant message changed before reconciliation.",
                  });
                }
              }
              const committedEvents: OrchestrationEvent[] = [];
              let nextCommandReadModel = commandReadModel;

              for (const nextEvent of eventBases) {
                const savedEvent = yield* eventStore.append(nextEvent);
                nextCommandReadModel = yield* projectEvent(nextCommandReadModel, savedEvent);
                yield* projectionPipeline.projectEvent(savedEvent);
                committedEvents.push(savedEvent);
              }

              const lastSavedEvent = committedEvents.at(-1) ?? null;
              if (lastSavedEvent === null) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Command produced no events.",
                });
              }

              // A replay after a crash can regroup fine-grained deltas under
              // *different* command IDs. Record coverage atomically with the
              // actual append so command receipts cannot miss a partial overlap.
              const applied = envelope.command;
              if (
                (applied.type === "thread.message.assistant.delta" ||
                  applied.type === "thread.message.assistant.complete") &&
                applied.providerCursor !== undefined
              ) {
                yield* sql`INSERT INTO provider_assistant_projection_cursors(thread_id,message_id,through_cursor)
                  VALUES (${applied.threadId},${applied.messageId},${applied.providerCursor})
                  ON CONFLICT(thread_id,message_id) DO UPDATE SET through_cursor=MAX(through_cursor, excluded.through_cursor)`;
              }

              yield* commandReceiptRepository.upsert({
                commandId: envelope.command.commandId,
                aggregateKind: lastSavedEvent.aggregateKind,
                aggregateId: lastSavedEvent.aggregateId,
                acceptedAt: lastSavedEvent.occurredAt,
                resultSequence: lastSavedEvent.sequence,
                status: "accepted",
                error: null,
              });

              return {
                committedEvents,
                lastSequence: lastSavedEvent.sequence,
                nextCommandReadModel,
              } as const;
            }),
          )
          .pipe(
            Effect.catchTag("SqlError", (sqlError) =>
              Effect.fail(
                toPersistenceSqlError("OrchestrationEngine.processEnvelope:transaction")(sqlError),
              ),
            ),
          );

        commandReadModel = committedCommand.nextCommandReadModel;
        for (const [index, event] of committedCommand.committedEvents.entries()) {
          yield* PubSub.publish(eventPubSub, event);
          if (index === 0) {
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationCommandAckDuration,
                metricAttributes({
                  ...baseMetricAttributes,
                  ackEventType: event.type,
                }),
              ),
              Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - envelope.startedAtMs)),
            );
          }
        }
        return { sequence: committedCommand.lastSequence };
      }).pipe(Effect.withSpan(`orchestration.command.${envelope.command.type}`)),
    ).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupt"
              : "failure";
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandDuration,
              metricAttributes(baseMetricAttributes),
            ),
            Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - processingStartedAtMs)),
          );
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandsTotal,
              metricAttributes({
                ...baseMetricAttributes,
                outcome,
              }),
            ),
            1,
          );

          if (Exit.isSuccess(exit)) {
            yield* Ref.update(commandCounters, (current) => ({
              ...current,
              acceptedCommandCount: current.acceptedCommandCount + 1,
            }));
            yield* Deferred.succeed(envelope.result, exit.value);
            return;
          }

          const error = Cause.squash(exit.cause) as OrchestrationDispatchError;
          yield* Ref.update(commandCounters, (current) =>
            isOrchestrationCommandInvariantError(error) ||
            isOrchestrationCommandPreviouslyRejectedError(error)
              ? {
                  ...current,
                  rejectedCommandCount: current.rejectedCommandCount + 1,
                }
              : {
                  ...current,
                  failedCommandCount: current.failedCommandCount + 1,
                },
          );
          if (!isOrchestrationCommandPreviouslyRejectedError(error)) {
            yield* reconcileReadModelAfterDispatchFailure.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "failed to reconcile orchestration read model after dispatch failure",
                ).pipe(
                  Effect.annotateLogs({
                    commandId: envelope.command.commandId,
                    snapshotSequence: commandReadModel.snapshotSequence,
                  }),
                ),
              ),
            );

            // An operator can resolve a pending request after a repair attempt.
            // Keep only successful receipts for this retryable command.
            if (
              isOrchestrationCommandInvariantError(error) &&
              envelope.command.type !== "thread.session.reconcile-terminal"
            ) {
              yield* commandReceiptRepository
                .upsert({
                  commandId: envelope.command.commandId,
                  aggregateKind: aggregateRef.aggregateKind,
                  aggregateId: aggregateRef.aggregateId,
                  acceptedAt: yield* nowIso,
                  resultSequence: commandReadModel.snapshotSequence,
                  status: "rejected",
                  error: error.message,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }

          yield* Deferred.fail(envelope.result, error);
        }),
      ),
    );
  };

  yield* projectionPipeline.bootstrap;
  commandReadModel = yield* projectionSnapshotQuery.getCommandReadModel();

  const stableProjectionSequence = Effect.sync(() =>
    projectionWriteInProgress ? undefined : commandReadModel.snapshotSequence,
  );
  const worker = Effect.forever(
    Queue.take(commandQueue).pipe(
      Effect.flatMap((envelope) =>
        Effect.suspend(() => {
          projectionWriteInProgress = true;
          return processEnvelope(envelope);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              projectionWriteInProgress = false;
            }),
          ),
        ),
      ),
    ),
  );
  yield* Effect.forkScoped(worker);
  yield* Effect.logDebug("orchestration engine started").pipe(
    Effect.annotateLogs({ sequence: commandReadModel.snapshotSequence }),
  );

  const readEvents: OrchestrationEngineShape["readEvents"] = (fromSequenceExclusive) =>
    eventStore.readFromSequence(fromSequenceExclusive);

  const dispatch: OrchestrationEngineShape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const result = yield* Deferred.make<{ sequence: number }, OrchestrationDispatchError>();
      yield* Queue.offer(commandQueue, {
        command,
        result,
        startedAtMs: yield* Clock.currentTimeMillis,
      });
      return yield* Deferred.await(result);
    });

  const diagnosticsSnapshot: OrchestrationEngineShape["diagnosticsSnapshot"] = Effect.gen(
    function* () {
      const counters = yield* Ref.get(commandCounters);
      const commandQueueDepth = yield* Queue.size(commandQueue);
      return {
        ...counters,
        commandQueueDepth,
        commandReadModelSequence: commandReadModel.snapshotSequence,
      };
    },
  );

  return {
    readEvents,
    dispatch,
    stableProjectionSequence,
    diagnosticsSnapshot,
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (wsServer, ProviderRuntimeIngestion, CheckpointReactor, etc.)
    // each independently receive all domain events.
    get streamDomainEvents(): OrchestrationEngineShape["streamDomainEvents"] {
      return Stream.fromPubSub(eventPubSub);
    },
  } satisfies OrchestrationEngineShape;
});

export const OrchestrationEngineLive = Layer.effect(
  OrchestrationEngineService,
  makeOrchestrationEngine,
).pipe(
  Layer.provide(ProjectionTurnRepositoryLive),
  Layer.provide(ProjectionThreadRepositoryLive),
  Layer.provide(ProjectionThreadSessionRepositoryLive),
);
