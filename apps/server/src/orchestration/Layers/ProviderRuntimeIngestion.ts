import { isRequestProjection, pendingRequestActivities } from "../providerPendingActivities.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { createHash } from "node:crypto";
import {
  ApprovalRequestId,
  type AssistantDeliveryMode,
  CommandId,
  defaultInstanceIdForDriver,
  EventId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationCommand,
  type OrchestrationMessage,
  type OrchestrationProposedPlanId,
  CheckpointRef,
  isToolLifecycleItemType,
  ThreadId,
  type ThreadTokenUsageSnapshot,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationProposedPlan,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import { readCafeCodeEnv } from "@cafecode/shared/compatEnv";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schedule from "effect/Schedule";
import { makeDrainableWorker } from "@cafecode/shared/DrainableWorker";

import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { readCodexSafetyBlock } from "../../provider/CodexSafetyBlock.ts";
import type { ProjectionRepositoryError } from "../../persistence/Errors.ts";
import {
  UsageStatsRepository,
  type UsageStatsRepositoryShape,
} from "../../persistence/Services/UsageStats.ts";
import { UsageStatsRepositoryLive } from "../../persistence/Layers/UsageStats.ts";
import { localDayKey } from "../../usageStats/dayBuckets.ts";
import { ProjectionStateRepository } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionStateRepositoryLive } from "../../persistence/Layers/ProjectionState.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { isGitRepository } from "../../git/Utils.ts";
import {
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  isProviderDaemonQuarantineGap,
  readProviderDaemonRuntimeEventCursor,
} from "../../providerDaemon/ProviderDaemonRuntimeCursor.ts";
import { TERMINAL_OWNER_CHANGED } from "../terminalSessionReconciliation.ts";
import {
  makeCodexInterruptionRecovery,
  type CodexInterruptionRecoveryRequest,
} from "../codexInterruptionRecovery.ts";
import { makeProviderReplayRecovery } from "../providerReplayRecovery.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import {
  makeBufferedReplayBarrier,
  preserveFailedProjection,
  retryProjectionSql,
} from "../providerProjectionDelivery.ts";
import {
  recordProviderRuntimeIngestionCursor,
  recordProviderRuntimeIngestionGapSuspected,
} from "../../providerDaemon/ProviderRuntimeIngestionProgress.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderRuntimeIngestionService,
  type ProviderRuntimeIngestionShape,
} from "../Services/ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";
import {
  assistantCompletionSourceThreadId,
  assistantCompletionTextFromRuntimeEvent,
  assistantCompletionTextUnavailable,
  completedAssistantTextDelta,
  hasRenderableAssistantText,
  isAuthoritativeCodexAssistantCompletion,
} from "../providerAssistantCompletionText.ts";
import {
  canRestoreAssistantText,
  hasSplitAssistantSegments,
  selectHistoricalAssistantFinalText,
} from "../providerAssistantFinalTextReconciliation.ts";
import { AssistantStreamTextCommitment } from "../providerAssistantStreamCommitment.ts";
import { classifyMatrixActivityObservation } from "../matrixActivityObservation.ts";
import { sanitizeProviderToolData } from "@cafecode/shared/activityPayloadSanitizer";
import { ServerSettingsService } from "../../serverSettings.ts";

const providerTurnKey = (threadId: ThreadId, turnId: TurnId) =>
  `${JSON.stringify(threadId)}:${turnId}`;
const streamKey = (threadId: ThreadId, messageId: MessageId) =>
  MessageId.make(JSON.stringify([threadId, messageId]));
const providerRuntimeEventKey = (event: ProviderRuntimeEvent) =>
  `${event.provider}:${event.threadId}:${event.eventId}`;
const providerCommandId = (
  event: ProviderRuntimeEvent,
  tag: string,
  discriminator?: string,
): CommandId =>
  // Provider daemon reconnects and session resume backfills may replay the
  // same canonical ProviderRuntimeEvent. Keep command IDs deterministic so
  // orchestration command receipts collapse replays instead of appending the
  // same assistant delta, terminal marker, or activity a second time. Some
  // provider events intentionally fan out to multiple orchestration commands,
  // so callers pass a stable discriminator such as messageId or activityId.
  CommandId.make(
    `provider:${providerRuntimeEventKey(event)}:${tag}${discriminator ? `:${discriminator}` : ""}`,
  );

interface AssistantSegmentState {
  baseKey: string;
  nextSegmentIndex: number;
  activeMessageId: MessageId | null;
}

interface AssistantTurnSegmentState {
  readonly channels: ReadonlyMap<string, AssistantSegmentState>;
}

const TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY = 10_000;
const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY = 20_000;
const BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY = 10_000;
const PROCESSED_RUNTIME_EVENT_IDS_CACHE_CAPACITY = 100_000;
const PROCESSED_RUNTIME_EVENT_IDS_TTL = Duration.minutes(120);
const PROVIDER_DAEMON_RUNTIME_CURSOR_PERSIST_INTERVAL = 1_000;
const RUNTIME_INGESTION_MAX_BATCH_SIZE = 64;
const ACCOUNTING_RETRY_INTERVAL = Duration.millis(500);
const ACCOUNTING_RETRY_LIMIT = 3;
const ACCOUNTING_RETRY_BATCH_SIZE = 8;
const MAX_PENDING_ACCOUNTING_OBSERVATIONS = 128;
const USAGE_ACCOUNTING_GAP_PROJECTOR = "provider-usage-accounting-gap";
const MAX_BUFFERED_ASSISTANT_CHARS = 24_000;
const STREAMED_MESSAGE_IDS_CACHE_CAPACITY = 20_000;
const ASSISTANT_STREAM_COMMITMENT_CACHE_CAPACITY = 20_000;
// When the user enables assistant streaming, keep the durable projection close
// to the provider's live stream. We still coalesce a small amount to avoid
// rewriting SQLite rows for every tiny token, but this threshold must stay low
// enough that Codex output does not appear as "first token, then whole
// paragraph" when upstream emits many fine-grained deltas.
const STREAMING_ASSISTANT_DELTA_FLUSH_CHARS = 48;
const STREAMING_ASSISTANT_PUNCTUATION_FLUSH_REGEX = /[.!?。！？]\s*$/u;
const STRICT_PROVIDER_LIFECYCLE_GUARD =
  readCafeCodeEnv(process.env, "CAFE_CODE_STRICT_PROVIDER_LIFECYCLE_GUARD") !== "0";

type RuntimeIngestionDomainEvent = Extract<
  OrchestrationEvent,
  {
    type: "thread.turn-start-requested" | "thread.goal-set-requested" | "thread.goal-synced";
  }
>;

type RuntimeIngestionInput =
  | {
      source: "runtime";
      event: ProviderRuntimeEvent;
    }
  | {
      source: "domain";
      event: RuntimeIngestionDomainEvent;
    }
  | {
      source: "codex-interruption-recovery";
      request: CodexInterruptionRecoveryRequest;
      done: Deferred.Deferred<void>;
    }
  | { source: "accounting-retry" }
  | { source: "checkpoint" };

interface PendingAccountingObservation {
  readonly input: Parameters<UsageStatsRepositoryShape["recordAccountingSnapshot"]>[0];
  readonly cursor: number | undefined;
  retriesRemaining: number;
}

function nativeCodexCommandOutput(input: RuntimeIngestionInput) {
  if (input.source !== "runtime") return undefined;
  const { event } = input;
  return event.provider === "codex" &&
    event.type === "content.delta" &&
    event.payload.streamKind === "command_output" &&
    event.providerInstanceId &&
    event.turnId &&
    event.itemId &&
    event.raw?.source === "codex.app-server.notification" &&
    event.raw.method === "item/commandExecution/outputDelta"
    ? event
    : undefined;
}

function toTurnId(value: TurnId | string | undefined): TurnId | undefined {
  return value === undefined ? undefined : TurnId.make(String(value));
}

function toApprovalRequestId(value: string | undefined): ApprovalRequestId | undefined {
  return value === undefined ? undefined : ApprovalRequestId.make(value);
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function hasAssistantMessageForTurn(
  messages: ReadonlyArray<OrchestrationMessage>,
  turnId: TurnId,
  options?: { readonly streamingOnly?: boolean },
): boolean {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }
    if (message.role !== "assistant" || message.turnId !== turnId) {
      continue;
    }
    if (options?.streamingOnly === true && !message.streaming) {
      continue;
    }
    return true;
  }
  return false;
}

function findMessageById(
  messages: ReadonlyArray<OrchestrationMessage>,
  messageId: MessageId,
): OrchestrationMessage | undefined {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.id === messageId) {
      return message;
    }
  }
  return undefined;
}

function findProposedPlanById(
  proposedPlans: ReadonlyArray<
    Pick<OrchestrationProposedPlan, "id" | "createdAt" | "implementedAt" | "implementationThreadId">
  >,
  planId: string,
):
  | Pick<OrchestrationProposedPlan, "id" | "createdAt" | "implementedAt" | "implementationThreadId">
  | undefined {
  for (let index = 0; index < proposedPlans.length; index += 1) {
    const proposedPlan = proposedPlans[index];
    if (proposedPlan?.id === planId) {
      return proposedPlan;
    }
  }
  return undefined;
}

function hasCheckpointForTurn(
  checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
  turnId: TurnId,
): boolean {
  for (let index = 0; index < checkpoints.length; index += 1) {
    if (checkpoints[index]?.turnId === turnId) {
      return true;
    }
  }
  return false;
}

function maxCheckpointTurnCount(
  checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
): number {
  let maxTurnCount = 0;
  for (let index = 0; index < checkpoints.length; index += 1) {
    const checkpoint = checkpoints[index];
    if (checkpoint && checkpoint.checkpointTurnCount > maxTurnCount) {
      maxTurnCount = checkpoint.checkpointTurnCount;
    }
  }
  return maxTurnCount;
}

function truncateDetail(value: string, limit = 180): string {
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function normalizeProposedPlanMarkdown(planMarkdown: string | undefined): string | undefined {
  const trimmed = planMarkdown?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed;
}

function normalizedAssistantDedupText(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isCodexSnapshotBackfillEvent(event: ProviderRuntimeEvent): boolean {
  return String(event.eventId).startsWith("codex-snapshot:");
}

function hasSameTurnAssistantTextMessage(
  messages: ReadonlyArray<OrchestrationMessage>,
  input: {
    readonly turnId: TurnId;
    readonly text: string | undefined;
    readonly excludeMessageId: MessageId;
  },
): boolean {
  const normalizedText = normalizedAssistantDedupText(input.text);
  if (!normalizedText) {
    return false;
  }

  for (const message of messages) {
    if (message.id === input.excludeMessageId) {
      continue;
    }
    if (message.role !== "assistant" || message.turnId !== input.turnId || message.streaming) {
      continue;
    }
    if ((message.attachments?.length ?? 0) > 0) {
      continue;
    }
    if (normalizedAssistantDedupText(message.text) === normalizedText) {
      return true;
    }
  }
  return false;
}

function proposedPlanIdForTurn(threadId: ThreadId, turnId: TurnId): string {
  return `plan:${threadId}:turn:${turnId}`;
}

function proposedPlanIdFromEvent(event: ProviderRuntimeEvent, threadId: ThreadId): string {
  const turnId = toTurnId(event.turnId);
  if (turnId) {
    return proposedPlanIdForTurn(threadId, turnId);
  }
  if (event.itemId) {
    return `plan:${threadId}:item:${event.itemId}`;
  }
  return `plan:${threadId}:event:${event.eventId}`;
}

function assistantSegmentBaseKeyFromEvent(event: ProviderRuntimeEvent): string {
  return String(event.itemId ?? event.turnId ?? event.eventId);
}

function assistantSegmentHasStableItemKey(event: ProviderRuntimeEvent): boolean {
  return event.itemId !== undefined;
}

function assistantSegmentChannelKeyFromEvent(event: ProviderRuntimeEvent): string {
  const completionSourceThreadId = assistantCompletionSourceThreadId(event);
  if (completionSourceThreadId !== undefined) {
    return `${event.provider}:${completionSourceThreadId}`;
  }

  const rawPayload = event.raw?.payload;
  if (typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload)) {
    const providerThreadId = Reflect.get(rawPayload, "threadId");
    // Native provider conversation ids are small opaque identifiers. Bound the
    // value before using it as a cache key so a malformed or adversarial
    // provider event cannot retain an unbounded string in hot ingestion state.
    if (
      typeof providerThreadId === "string" &&
      providerThreadId.length > 0 &&
      providerThreadId.length <= 256
    ) {
      return `${event.provider}:${providerThreadId}`;
    }
  }
  return `${event.provider}:primary`;
}

function assistantSegmentMessageId(baseKey: string, segmentIndex: number): MessageId {
  return MessageId.make(
    segmentIndex === 0 ? `assistant:${baseKey}` : `assistant:${baseKey}:segment:${segmentIndex}`,
  );
}
function buildContextWindowActivityPayload(
  event: ProviderRuntimeEvent,
): ThreadTokenUsageSnapshot | undefined {
  if (event.type !== "thread.token-usage.updated" || event.payload.usage.usedTokens <= 0) {
    return undefined;
  }
  return event.payload.usage;
}

function itemLifecycleActivitySummary(
  payload: ProviderRuntimeEvent["payload"],
  lifecycle: "started" | "completed",
): string {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "itemType" in payload &&
    payload.itemType === "context_compaction"
  ) {
    return lifecycle === "started" ? "Context compaction started" : "Context compacted";
  }

  if (
    typeof payload === "object" &&
    payload !== null &&
    "title" in payload &&
    typeof payload.title === "string" &&
    payload.title.trim().length > 0
  ) {
    return lifecycle === "started" ? `${payload.title} started` : payload.title;
  }

  return lifecycle === "started" ? "Tool started" : "Tool";
}

function normalizeRuntimeTurnState(
  value: string | undefined,
): "completed" | "failed" | "interrupted" | "cancelled" {
  switch (value) {
    case "failed":
    case "interrupted":
    case "cancelled":
    case "completed":
      return value;
    default:
      return "completed";
  }
}

function orchestrationSessionStatusFromRuntimeState(
  state: "starting" | "running" | "waiting" | "ready" | "interrupted" | "stopped" | "error",
): "starting" | "running" | "ready" | "interrupted" | "stopped" | "error" {
  switch (state) {
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "ready":
      return "ready";
    case "interrupted":
      return "interrupted";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
  }
}

function orchestrationSessionStatusFromRuntimeThreadState(
  state: "active" | "idle" | "closed" | "error",
): "running" | "ready" | "stopped" | "error" {
  switch (state) {
    case "active":
      return "running";
    case "idle":
      return "ready";
    case "closed":
      return "stopped";
    case "error":
      return "error";
  }
}

function runtimeThreadStateAffectsSession(
  state: string,
): state is "active" | "idle" | "closed" | "error" {
  return state === "active" || state === "idle" || state === "closed" || state === "error";
}

function runtimeEventCarriesActiveTurnWork(event: ProviderRuntimeEvent): boolean {
  switch (event.type) {
    case "content.delta":
    case "turn.proposed.delta":
    case "item.started":
    case "item.updated":
    case "task.started":
    case "task.progress":
    case "hook.started":
    case "hook.progress":
    case "tool.progress":
      return true;
    default:
      return false;
  }
}

function requestKindFromCanonicalRequestType(
  requestType: string | undefined,
): "command" | "file-read" | "file-change" | undefined {
  switch (requestType) {
    case "command_execution_approval":
    case "exec_command_approval":
      return "command";
    case "file_read_approval":
      return "file-read";
    case "file_change_approval":
    case "apply_patch_approval":
      return "file-change";
    default:
      return undefined;
  }
}

function runtimeEventToActivities(
  event: ProviderRuntimeEvent,
): ReadonlyArray<OrchestrationThreadActivity> {
  const maybeSequence = (() => {
    const eventWithSequence = event as ProviderRuntimeEvent & { sessionSequence?: number };
    return eventWithSequence.sessionSequence !== undefined
      ? { sequence: eventWithSequence.sessionSequence }
      : {};
  })();
  switch (event.type) {
    case "turn.completed": {
      const safetyBlock = event.provider === "codex" && readCodexSafetyBlock(event.raw?.payload);
      if (!safetyBlock) return [];
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "error",
          kind: "runtime.error",
          summary: "Provider safety block",
          payload: {
            message: "Codex ended this task after a provider safety review.",
            detail: [
              "Review the preceding actions. Repeating the prompt does not clear this block.",
              ...(safetyBlock.explanation ? [`Provider finding:\n${safetyBlock.explanation}`] : []),
            ].join("\n\n"),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "request.opened": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = requestKindFromCanonicalRequestType(event.payload.requestType);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "approval",
          kind: "approval.requested",
          summary:
            requestKind === "command"
              ? "Command approval requested"
              : requestKind === "file-read"
                ? "File-read approval requested"
                : requestKind === "file-change"
                  ? "File-change approval requested"
                  : "Approval requested",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            supportsSessionApproval:
              event.payload.supportsSessionApproval ??
              (event.provider === "codex" || event.provider === "opencode"),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "request.resolved": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = requestKindFromCanonicalRequestType(event.payload.requestType);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "approval",
          kind: "approval.resolved",
          summary: "Approval resolved",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            ...(event.payload.decision ? { decision: event.payload.decision } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "runtime.error": {
      const safetyBlock = event.provider === "codex" && readCodexSafetyBlock(event.payload.detail);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "error",
          kind: "runtime.error",
          summary: safetyBlock ? "Provider safety block" : "Runtime error",
          payload: {
            message: truncateDetail(event.payload.message),
            ...(safetyBlock
              ? {
                  detail: [
                    "Codex ended this task after a provider safety review. Review the preceding actions. Repeating the prompt does not clear this block.",
                    ...(safetyBlock.explanation
                      ? [`Provider finding:\n${safetyBlock.explanation}`]
                      : []),
                  ].join("\n\n"),
                }
              : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "runtime.warning": {
      const detail = event.payload.detail;
      const safetyBlock = event.provider === "codex" && readCodexSafetyBlock(detail);
      const isRetrying =
        !safetyBlock &&
        detail !== null &&
        typeof detail === "object" &&
        !Array.isArray(detail) &&
        "willRetry" in detail &&
        detail.willRetry === true;
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "runtime.warning",
          summary: safetyBlock
            ? "Subagent safety block"
            : isRetrying
              ? "Provider transport retrying"
              : "Runtime warning",
          payload: {
            message: truncateDetail(event.payload.message),
            ...(safetyBlock
              ? {
                  detail:
                    safetyBlock.explanation ??
                    "Codex ended the subagent task after a provider safety review.",
                }
              : event.payload.detail !== undefined
                ? { detail: event.payload.detail }
                : {}),
            ...(isRetrying ? { retrying: true } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "turn.plan.updated": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "turn.plan.updated",
          summary: "Plan updated",
          payload: {
            plan: event.payload.plan,
            ...(event.payload.explanation !== undefined
              ? { explanation: event.payload.explanation }
              : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "user-input.requested": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            questions: event.payload.questions,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "user-input.resolved": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "user-input.resolved",
          summary: "User input submitted",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            answers: event.payload.answers,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.started": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "task.started",
          summary:
            event.payload.taskType === "plan"
              ? "Plan task started"
              : event.payload.taskType === "approval-review"
                ? "Approval review started"
                : event.payload.taskType
                  ? `${event.payload.taskType} task started`
                  : "Task started",
          payload: {
            taskId: event.payload.taskId,
            ...(event.payload.taskType ? { taskType: event.payload.taskType } : {}),
            ...(event.payload.description
              ? { detail: truncateDetail(event.payload.description) }
              : {}),
            // Attest the delegation so activity connectors can render it. This
            // event came from the provider runtime stream, so `providerObserved`
            // is a fact rather than a claim; `toolId` gives the started/completed
            // pair a stable relation identity within the turn. Without this the
            // renderer has no evidence and deliberately draws nothing, which is
            // why orchestration looked idle while delegated work was running.
            observed: {
              providerObserved: true,
              activityType: "agent",
              toolId: event.payload.taskId,
            },
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.progress": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "task.progress",
          summary: "Reasoning update",
          payload: {
            taskId: event.payload.taskId,
            detail: truncateDetail(event.payload.summary ?? event.payload.description),
            ...(event.payload.summary ? { summary: truncateDetail(event.payload.summary) } : {}),
            ...(event.payload.lastToolName ? { lastToolName: event.payload.lastToolName } : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.completed": {
      const unfinishedAtResume = event.payload.reason === "unfinished_at_resume";
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: event.payload.status === "failed" && !unfinishedAtResume ? "error" : "info",
          kind: "task.completed",
          summary: unfinishedAtResume
            ? "Task closed during session resume"
            : event.payload.status === "failed"
              ? "Task failed"
              : event.payload.status === "stopped"
                ? "Task stopped"
                : "Task completed",
          payload: {
            taskId: event.payload.taskId,
            status: event.payload.status,
            ...(event.payload.reason ? { reason: event.payload.reason } : {}),
            ...(event.payload.taskType ? { taskType: event.payload.taskType } : {}),
            ...(event.payload.durationMs !== undefined
              ? { durationMs: event.payload.durationMs }
              : {}),
            ...(event.payload.summary ? { detail: truncateDetail(event.payload.summary) } : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
            // Pairs with the matching `task.started` attestation above; the
            // shared `toolId` is what lets a connector span the delegation.
            ...(unfinishedAtResume
              ? {}
              : {
                  observed: {
                    providerObserved: true,
                    activityType: "agent",
                    toolId: event.payload.taskId,
                  },
                }),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "hook.started": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "hook.started",
          summary: `${event.payload.hookName} started`,
          payload: {
            hookId: event.payload.hookId,
            hookName: event.payload.hookName,
            hookEvent: event.payload.hookEvent,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "hook.progress": {
      const output = event.payload.output ?? event.payload.stdout ?? event.payload.stderr;
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "hook.progress",
          summary: "Hook progress",
          payload: {
            hookId: event.payload.hookId,
            ...(output ? { detail: truncateDetail(output) } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "hook.completed": {
      const output = event.payload.output ?? event.payload.stdout ?? event.payload.stderr;
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: event.payload.outcome === "error" ? "error" : "tool",
          kind: "hook.completed",
          summary:
            event.payload.outcome === "error"
              ? "Hook failed"
              : event.payload.outcome === "cancelled"
                ? "Hook stopped"
                : "Hook completed",
          payload: {
            hookId: event.payload.hookId,
            outcome: event.payload.outcome,
            ...(output ? { detail: truncateDetail(output) } : {}),
            ...(event.payload.exitCode !== undefined ? { exitCode: event.payload.exitCode } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "thread.state.changed": {
      if (event.payload.state !== "compacted") {
        return [];
      }

      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "context-compaction",
          summary: "Context compacted",
          payload: {
            state: event.payload.state,
            ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "model.rerouted": {
      // A decode rate must not combine samples from two models. Keep only the
      // boundary, without the provider's explanation or model identifiers.
      const turnId = toTurnId(event.turnId);
      if (!turnId) return [];
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "model.rerouted",
          summary: "Model changed",
          payload: {},
          turnId,
          ...maybeSequence,
        },
      ];
    }

    case "thread.token-usage.updated": {
      const payload = buildContextWindowActivityPayload(event);
      if (!payload) {
        return [];
      }

      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "context-window.updated",
          summary: "Context window updated",
          payload,
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.updated": {
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      const sanitizedData = sanitizeProviderToolData(event.payload.data, {
        itemType: event.payload.itemType,
      });
      const observed = classifyMatrixActivityObservation({
        itemType: event.payload.itemType,
        data: sanitizedData,
      });
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.updated",
          summary: event.payload.title ?? "Tool updated",
          payload: {
            itemType: event.payload.itemType,
            ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
            ...(event.payload.status ? { status: event.payload.status } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(observed !== undefined ? { observed } : {}),
            ...(sanitizedData !== undefined ? { data: sanitizedData } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.completed": {
      if (event.payload.itemType === "assistant_message" && event.payload.questions?.length) {
        return [
          {
            id: event.eventId,
            createdAt: event.createdAt,
            tone: "info",
            kind: "user-input.async-requested",
            summary: "Optional questions",
            payload: {
              ...(event.itemId ? { itemId: event.itemId } : {}),
              questions: event.payload.questions,
            },
            turnId: toTurnId(event.turnId) ?? null,
            ...maybeSequence,
          },
        ];
      }
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      const sanitizedData = sanitizeProviderToolData(event.payload.data, {
        itemType: event.payload.itemType,
      });
      const observed = classifyMatrixActivityObservation({
        itemType: event.payload.itemType,
        data: sanitizedData,
      });
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.completed",
          summary: itemLifecycleActivitySummary(event.payload, "completed"),
          payload: {
            itemType: event.payload.itemType,
            ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(observed !== undefined ? { observed } : {}),
            ...(sanitizedData !== undefined ? { data: sanitizedData } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.started": {
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      const sanitizedData = sanitizeProviderToolData(event.payload.data, {
        itemType: event.payload.itemType,
      });
      const observed = classifyMatrixActivityObservation({
        itemType: event.payload.itemType,
        data: sanitizedData,
      });
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.started",
          summary: itemLifecycleActivitySummary(event.payload, "started"),
          payload: {
            itemType: event.payload.itemType,
            ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(observed !== undefined ? { observed } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    default:
      break;
  }

  return [];
}

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const dispatchProjection = (command: OrchestrationCommand) =>
    retryProjectionSql(Effect.suspend(() => orchestrationEngine.dispatch(command)));
  const replayBarrier = makeBufferedReplayBarrier();
  const sql = yield* SqlClient.SqlClient;
  let replayGap = false;
  const requestActivities = pendingRequestActivities(sql, orchestrationEngine, () => {
    replayGap = true;
  });
  // This map holds only identifiers, never the raw notification.
  const providerCoverage = (event: ProviderRuntimeEvent) => {
    const providerCursor = readProviderDaemonRuntimeEventCursor(event);
    return providerCursor === undefined ? {} : { providerCursor };
  };
  let replayCoverageThrough = 0;
  interface PendingAssistantChunk {
    first: number;
    last: number;
    commandId: CommandId;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
  }
  const pendingChunks = new Map<MessageId, PendingAssistantChunk>();
  const pendingPlans = new Map<string, { first: number; last: number; threadId: ThreadId }>();
  const stagedPlans = new Map<string, { cursor: number; threadId: ThreadId }>();
  const recovery = yield* makeProviderReplayRecovery;
  const codexRecovery = yield* makeCodexInterruptionRecovery;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const receiptBus = yield* RuntimeReceiptBus;
  const projectionStateRepository = yield* ProjectionStateRepository;
  const projectionTurnRepository = yield* ProjectionTurnRepository;
  const serverSettingsService = yield* ServerSettingsService;
  const usageStatsRepository = yield* UsageStatsRepository;
  const pendingAccounting: PendingAccountingObservation[] = [];
  let accountingGapLoaded = false;
  let persistedAccountingGap: number | undefined;
  let pendingAccountingGap: number | undefined;
  let nextAccountingGapWarningAt = 0;
  let scheduledAccountingRetry = false;
  let checkpointScheduled = false;
  let nextAccountingRetry = 0;
  let lastPersistedProviderDaemonCursor = 0;
  let pendingProviderDaemonCursor = 0;
  // Codex app-server owns goal continuation and emits the next turn itself.
  // This bounded set bridges the intentional gap between one turn completing
  // and the next goal turn starting, without manufacturing a Cafe prompt.
  const activeGoalThreadIds = new Set<string>();

  const loadAccountingGap = Effect.gen(function* () {
    if (accountingGapLoaded) return true;
    const stored = yield* projectionStateRepository
      .getByProjector({ projector: USAGE_ACCOUNTING_GAP_PROJECTOR })
      .pipe(Effect.option);
    if (Option.isNone(stored)) return false;
    persistedAccountingGap = Option.map(stored.value, (state) => state.lastAppliedSequence).pipe(
      Option.getOrUndefined,
    );
    accountingGapLoaded = true;
    return true;
  });

  const persistAccountingGap = Effect.gen(function* () {
    const cursor = pendingAccountingGap;
    if (cursor === undefined) return true;
    if (!(yield* loadAccountingGap)) return false;
    if (persistedAccountingGap === undefined || cursor > persistedAccountingGap) {
      const stored = yield* projectionStateRepository
        .upsert({
          projector: USAGE_ACCOUNTING_GAP_PROJECTOR,
          lastAppliedSequence: cursor,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        })
        .pipe(Effect.option);
      if (Option.isNone(stored)) return false;
      persistedAccountingGap = cursor;
    }
    pendingAccountingGap = undefined;
    return true;
  });
  // A user interrupt is a cancellation barrier, even if an in-flight Codex
  // goal-accounting notification still reports the goal as active. Upstream
  // Codex pauses active goals on interrupt and does not reinterpret the
  // terminal interrupted turn as provider continuation. Keep this index
  // separate from activeGoalThreadIds so delayed provider notifications cannot
  // reopen a turn the user explicitly stopped.
  const interruptedGoalThreadIds = new Set<string>();

  const admissibleProviderDaemonCursor = () => {
    const pendingCursor = pendingAccounting.find((entry) => entry.cursor !== undefined)?.cursor;
    const barrier = Math.min(
      pendingCursor ?? Number.POSITIVE_INFINITY,
      replayBarrier.firstPending(),
    );
    return Math.max(0, Math.min(pendingProviderDaemonCursor, barrier - 1));
  };

  const persistProviderDaemonCursor = (options?: {
    readonly force?: boolean;
  }): Effect.Effect<void> =>
    Effect.gen(function* () {
      const cursorToPersist = admissibleProviderDaemonCursor();
      if (cursorToPersist <= lastPersistedProviderDaemonCursor) return;
      if (
        options?.force !== true &&
        cursorToPersist - lastPersistedProviderDaemonCursor <
          PROVIDER_DAEMON_RUNTIME_CURSOR_PERSIST_INTERVAL
      )
        return;
      // Record intentionally discarded accounting observations before journal
      // retention can prune them behind the canonical cursor.
      if (!(yield* persistAccountingGap)) return;
      yield* projectionStateRepository
        .upsert({
          projector: PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
          lastAppliedSequence: cursorToPersist,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              lastPersistedProviderDaemonCursor = cursorToPersist;
            }).pipe(
              Effect.andThen(
                sql`DELETE FROM provider_assistant_projection_cursors WHERE through_cursor<=${cursorToPersist}`,
              ),
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("provider runtime ingestion cursor persist failed", {
              projector: PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
              cursor: cursorToPersist,
              cause: Cause.pretty(cause),
            }),
          ),
        );
    });

  yield* Effect.addFinalizer(() =>
    persistAccountingGap.pipe(Effect.andThen(persistProviderDaemonCursor({ force: true }))),
  );

  const observeProviderDaemonCursor = (cursor: number) =>
    Effect.gen(function* () {
      pendingProviderDaemonCursor = Math.max(pendingProviderDaemonCursor, cursor);
      // Diagnostics report consumption. Retention uses only the durable,
      // buffer-aware checkpoint, which may legitimately lag this cursor.
      recordProviderRuntimeIngestionCursor(cursor);
      yield* persistProviderDaemonCursor();
    });

  const tryAccountingObservation = (observation: PendingAccountingObservation) =>
    Effect.gen(function* () {
      if (!(yield* loadAccountingGap) || !(yield* persistAccountingGap)) return false;
      const gap = persistedAccountingGap;
      // Overlap replay cannot restore the original collection setting for
      // discarded revisions or establish a fresh baseline from before the gap.
      if (gap !== undefined && observation.cursor !== undefined && observation.cursor <= gap)
        return true;

      const { input } = observation;
      const result = yield* usageStatsRepository
        .recordAccountingSnapshot(gap === undefined ? input : { ...input, gapThrough: gap })
        .pipe(
          Effect.as("written" as const),
          Effect.catchTag("UsageAccountingObservationRejected", ({ reason }) =>
            Effect.as(
              Effect.logWarning(
                reason === "capacity"
                  ? "usage stats: accounting ledger reached its safe token limit"
                  : "usage stats: rejected invalid accounting observation",
              ),
              "rejected" as const,
            ),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.succeed("deferred" as const),
          ),
        );
      return result !== "deferred";
    });

  const discardPendingAccounting = (cursor?: number) =>
    Effect.gen(function* () {
      let through = Math.max(pendingAccountingGap ?? 0, cursor ?? 0);
      for (const observation of pendingAccounting) {
        through = Math.max(through, observation.cursor ?? 0);
      }
      pendingAccountingGap = through;
      pendingAccounting.length = 0;
      recordProviderRuntimeIngestionGapSuspected();
      const now = Date.now();
      if (now >= nextAccountingGapWarningAt) {
        nextAccountingGapWarningAt = now + 5_000;
        yield* Effect.logWarning(
          "usage stats: accounting observations skipped after a storage failure",
        );
      }
    });

  const admitUsageAccounting = (
    event: Extract<ProviderRuntimeEvent, { type: "thread.usage-accounting.updated" }>,
  ) =>
    Effect.gen(function* () {
      const cursor = readProviderDaemonRuntimeEventCursor(event);
      if (pendingAccounting.length >= MAX_PENDING_ACCOUNTING_OBSERVATIONS) {
        yield* discardPendingAccounting(cursor);
        return;
      }

      // Snapshot the collection choice before the first write. A retry of a
      // disabled observation must advance the watermark without charging it.
      const enabled = yield* serverSettingsService.getSettings.pipe(
        Effect.map((settings) => settings.usageStatsEnabled),
        Effect.catch(() =>
          Effect.as(
            Effect.logWarning(
              "usage stats: settings unavailable; recording accounting watermark only",
            ),
            false,
          ),
        ),
      );
      const observation = {
        cursor,
        input: {
          day: localDayKey(Date.parse(event.createdAt)),
          provider: event.provider,
          enabled,
          snapshot: event.payload,
        },
        retriesRemaining: ACCOUNTING_RETRY_LIMIT,
      };

      // Establish the replay barrier before yielding to SQLite. Later samples
      // wait behind this one so they cannot count across a failed watermark.
      pendingAccounting.push(observation);
      if (pendingAccounting.length !== 1 || Date.now() < nextAccountingRetry) return;
      if (yield* tryAccountingObservation(observation)) {
        pendingAccounting.shift();
      } else {
        yield* Effect.logWarning("usage stats: accounting write deferred");
      }
    });

  const retryUsageAccounting = Effect.gen(function* () {
    const beforeRetry = admissibleProviderDaemonCursor();
    for (let index = 0; index < ACCOUNTING_RETRY_BATCH_SIZE; index++) {
      const observation = pendingAccounting[0];
      if (observation === undefined) break;
      if (!(yield* tryAccountingObservation(observation))) {
        observation.retriesRemaining = Math.max(0, observation.retriesRemaining - 1);
        if (observation.retriesRemaining === 0) {
          nextAccountingRetry = Date.now() + 5_000;
          yield* discardPendingAccounting();
        }
        break;
      }
      pendingAccounting.shift();
    }
    const afterRetry = admissibleProviderDaemonCursor();
    if (afterRetry > beforeRetry) {
      recordProviderRuntimeIngestionCursor(afterRetry);
      yield* persistProviderDaemonCursor({ force: true });
    } else if (pendingAccountingGap !== undefined) {
      yield* persistAccountingGap;
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        scheduledAccountingRetry = false;
      }),
    ),
  );

  // Approval waits can span hours. The segment identity, accumulated digest
  // and unpublished bytes must all survive together until lifecycle cleanup.
  // Capacity bounds still apply independently of elapsed wall time.
  const turnMessageIdsByTurnKey = yield* Cache.make<string, Set<MessageId>>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    lookup: () => Effect.succeed(new Set<MessageId>()),
  });

  const bufferedAssistantTextByMessageId = yield* Cache.make<MessageId, string>({
    capacity: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY,
    // An uncommitted buffer owns a replay barrier until a write or explicit cancellation.
    lookup: () => Effect.succeed(""),
  });
  const streamedAssistantMessageIds = yield* Cache.make<MessageId, true>({
    capacity: STREAMED_MESSAGE_IDS_CACHE_CAPACITY,
    lookup: () => Effect.succeed(true),
  });
  const assistantStreamCommitmentsByMessageId = yield* Cache.make<
    MessageId,
    AssistantStreamTextCommitment
  >({
    capacity: ASSISTANT_STREAM_COMMITMENT_CACHE_CAPACITY,
    lookup: () => Effect.succeed(new AssistantStreamTextCommitment()),
  });

  const assistantSegmentStateByTurnKey = yield* Cache.make<string, AssistantTurnSegmentState>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    lookup: () =>
      Effect.die(
        new Error("assistant segment state should be read through getOption before initialization"),
      ),
  });

  const bufferedProposedPlanById = yield* Cache.make<
    string,
    { text: string; createdAt: string; threadId: ThreadId }
  >({
    capacity: BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY,
    // Uncommitted deltas may wait on an approval indefinitely. A spill
    // evicts text explicitly after it becomes durable.
    lookup: () => Effect.die(new Error("plan buffer requires explicit initialization")),
  });
  const processedRuntimeEventIds = yield* Cache.make<string, true>({
    capacity: PROCESSED_RUNTIME_EVENT_IDS_CACHE_CAPACITY,
    timeToLive: PROCESSED_RUNTIME_EVENT_IDS_TTL,
    lookup: () => Effect.succeed(true),
  });

  const resolveThreadDetail = Effect.fn("resolveThreadDetail")(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId)
      .pipe(retryProjectionSql, Effect.map(Option.getOrUndefined));
  });

  const resolveThreadShell = Effect.fn("resolveThreadShell")(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadShellById(threadId)
      .pipe(retryProjectionSql, Effect.map(Option.getOrUndefined));
  });

  const rememberAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.flatMap((existingIds) =>
        Cache.set(
          turnMessageIdsByTurnKey,
          providerTurnKey(threadId, turnId),
          Option.match(existingIds, {
            onNone: () => new Set([messageId]),
            onSome: (ids) => {
              const nextIds = new Set(ids);
              nextIds.add(messageId);
              return nextIds;
            },
          }),
        ),
      ),
    );

  const forgetAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.flatMap((existingIds) =>
        Option.match(existingIds, {
          onNone: () => Effect.void,
          onSome: (ids) => {
            const nextIds = new Set(ids);
            nextIds.delete(messageId);
            if (nextIds.size === 0) {
              return Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));
            }
            return Cache.set(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId), nextIds);
          },
        }),
      ),
    );

  const getAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.map((existingIds) =>
        Option.getOrElse(existingIds, (): Set<MessageId> => new Set<MessageId>()),
      ),
    );

  const clearAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));

  const getAssistantTurnSegmentState = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId));

  const getAssistantSegmentStateForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
  ) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.map((turnState) =>
        Option.flatMap(turnState, (entry) => {
          const state = entry.channels.get(assistantSegmentChannelKeyFromEvent(event));
          return state === undefined ? Option.none<AssistantSegmentState>() : Option.some(state);
        }),
      ),
    );

  const getActiveAssistantSegmentsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.map((turnState) =>
        Option.match(turnState, {
          onNone: () => [] as ReadonlyArray<readonly [string, AssistantSegmentState]>,
          onSome: (entry) =>
            Array.from(entry.channels.entries()).filter(
              (candidate): candidate is [string, AssistantSegmentState] =>
                candidate[1].activeMessageId !== null,
            ),
        }),
      ),
    );

  const setAssistantSegmentStateForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
    state: AssistantSegmentState,
  ) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.flatMap((existingState) => {
        const channels = new Map(
          Option.match(existingState, {
            onNone: () => [] as ReadonlyArray<readonly [string, AssistantSegmentState]>,
            onSome: (entry) => entry.channels,
          }),
        );
        channels.set(assistantSegmentChannelKeyFromEvent(event), state);
        return Cache.set(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId), {
          channels,
        });
      }),
    );

  const setAssistantSegmentStateForChannel = (
    threadId: ThreadId,
    turnId: TurnId,
    channelKey: string,
    state: AssistantSegmentState,
  ) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.flatMap((existingState) => {
        const channels = new Map(
          Option.match(existingState, {
            onNone: () => [] as ReadonlyArray<readonly [string, AssistantSegmentState]>,
            onSome: (entry) => entry.channels,
          }),
        );
        channels.set(channelKey, state);
        return Cache.set(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId), {
          channels,
        });
      }),
    );

  const clearAssistantSegmentStateForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.invalidate(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId));

  const getActiveAssistantMessageIdForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
  ) =>
    getAssistantSegmentStateForEvent(threadId, turnId, event).pipe(
      Effect.map((state) =>
        Option.flatMap(state, (entry) =>
          entry.activeMessageId ? Option.some(entry.activeMessageId) : Option.none(),
        ),
      ),
    );

  const getMatchingActiveAssistantMessageIdForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
  ) =>
    getAssistantSegmentStateForEvent(threadId, turnId, event).pipe(
      Effect.map((state) =>
        Option.flatMap(state, (entry) => {
          if (!entry.activeMessageId) {
            return Option.none<MessageId>();
          }

          if (!assistantSegmentHasStableItemKey(event)) {
            return Option.some(entry.activeMessageId);
          }

          return entry.baseKey === assistantSegmentBaseKeyFromEvent(event)
            ? Option.some(entry.activeMessageId)
            : Option.none<MessageId>();
        }),
      ),
    );

  const startAssistantSegmentForTurn = (input: {
    threadId: ThreadId;
    turnId: TurnId;
    baseKey: string;
    event: ProviderRuntimeEvent;
  }) =>
    getAssistantSegmentStateForEvent(input.threadId, input.turnId, input.event).pipe(
      Effect.flatMap((existingState) =>
        Effect.gen(function* () {
          const nextState = Option.match(existingState, {
            onNone: () => ({
              baseKey: input.baseKey,
              nextSegmentIndex: 1,
              activeMessageId: assistantSegmentMessageId(input.baseKey, 0),
            }),
            onSome: (state) => {
              const segmentIndex = state.baseKey === input.baseKey ? state.nextSegmentIndex : 0;
              const messageId = assistantSegmentMessageId(input.baseKey, segmentIndex);
              return {
                baseKey: input.baseKey,
                nextSegmentIndex: state.baseKey === input.baseKey ? state.nextSegmentIndex + 1 : 1,
                activeMessageId: messageId,
              } satisfies AssistantSegmentState;
            },
          });
          yield* setAssistantSegmentStateForEvent(
            input.threadId,
            input.turnId,
            input.event,
            nextState,
          );
          return nextState.activeMessageId!;
        }),
      ),
    );

  const getOrCreateAssistantMessageId = (input: {
    threadId: ThreadId;
    event: ProviderRuntimeEvent;
    turnId?: TurnId;
  }) =>
    Effect.gen(function* () {
      if (!input.turnId) {
        return assistantSegmentMessageId(assistantSegmentBaseKeyFromEvent(input.event), 0);
      }

      const activeMessageId = yield* getActiveAssistantMessageIdForEvent(
        input.threadId,
        input.turnId,
        input.event,
      );
      if (Option.isSome(activeMessageId)) {
        const state = yield* getAssistantSegmentStateForEvent(
          input.threadId,
          input.turnId,
          input.event,
        );
        const incomingBaseKey = assistantSegmentBaseKeyFromEvent(input.event);
        if (
          Option.isSome(state) &&
          (!assistantSegmentHasStableItemKey(input.event) ||
            state.value.baseKey === incomingBaseKey)
        ) {
          return activeMessageId.value;
        }
      }

      return yield* startAssistantSegmentForTurn({
        threadId: input.threadId,
        turnId: input.turnId,
        baseKey: assistantSegmentBaseKeyFromEvent(input.event),
        event: input.event,
      });
    });

  const appendBufferedAssistantText = (messageId: MessageId, delta: string) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.flatMap((existingText) =>
        Effect.gen(function* () {
          const nextText = Option.match(existingText, {
            onNone: () => delta,
            onSome: (text) => `${text}${delta}`,
          });
          if (nextText.length <= MAX_BUFFERED_ASSISTANT_CHARS) {
            yield* Cache.set(bufferedAssistantTextByMessageId, messageId, nextText);
            return "";
          }

          // Safety valve: flush full buffered text as an assistant delta to cap memory.
          return nextText;
        }),
      ),
    );

  const appendStreamingAssistantText = (messageId: MessageId, delta: string) =>
    Effect.gen(function* () {
      const alreadyStreamed = yield* Cache.getOption(streamedAssistantMessageIds, messageId);
      const existingText = yield* Cache.getOption(bufferedAssistantTextByMessageId, messageId);
      const nextText = Option.match(existingText, {
        onNone: () => delta,
        onSome: (text) => `${text}${delta}`,
      });
      if (Option.isNone(alreadyStreamed)) {
        // Match the Codex CLI's perceived responsiveness by projecting the
        // first assistant bytes immediately, then coalesce following deltas
        // before they cross Cafe's durable event/projection boundary. The
        // app-server emits fine-grained token deltas intended for a live
        // terminal stream; persisting each one rewrites the accumulated
        // message row repeatedly and turns long answers into quadratic I/O.
        yield* Cache.set(streamedAssistantMessageIds, messageId, true);
        // Streaming may have just been enabled with older bytes still pending.
        return nextText;
      }
      if (
        nextText.length >= STREAMING_ASSISTANT_DELTA_FLUSH_CHARS ||
        nextText.length > MAX_BUFFERED_ASSISTANT_CHARS ||
        delta.includes("\n") ||
        STREAMING_ASSISTANT_PUNCTUATION_FLUSH_REGEX.test(delta)
      ) {
        return nextText;
      }

      yield* Cache.set(bufferedAssistantTextByMessageId, messageId, nextText);
      return "";
    });

  const readBufferedAssistantText = (messageId: MessageId) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.map(Option.getOrElse(() => "")),
    );

  const clearBufferedAssistantText = (messageId: MessageId) =>
    Cache.invalidate(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          pendingChunks.delete(messageId);
          replayBarrier.release(messageId);
        }),
      ),
    );

  const recordAssistantStreamText = (messageId: MessageId, delta: string) =>
    Cache.getOption(assistantStreamCommitmentsByMessageId, messageId).pipe(
      Effect.flatMap((existingCommitment) =>
        Effect.sync(() => {
          const commitment = Option.getOrElse(
            existingCommitment,
            () => new AssistantStreamTextCommitment(),
          );
          // ProviderRuntimeIngestion's drainable worker processes canonical
          // events serially, so this mutable hash update preserves native delta
          // order without retaining another full copy of long assistant text.
          commitment.append(delta);
          return commitment;
        }),
      ),
      Effect.flatMap((commitment) =>
        Cache.set(assistantStreamCommitmentsByMessageId, messageId, commitment),
      ),
    );

  const takeBufferedProposedPlan = (planId: string) =>
    Effect.gen(function* () {
      const cached = Option.getOrUndefined(
        yield* Cache.getOption(bufferedProposedPlanById, planId),
      );
      if (cached || !stagedPlans.has(planId)) return cached;
      const [stored] = yield* sql<{ text: string; createdAt: string; threadId: ThreadId }>`
        SELECT thread_id AS threadId, markdown AS text, created_at AS createdAt FROM provider_pending_plans WHERE plan_id=${planId}`.pipe(
        Effect.mapError(toPersistenceSqlError("provider.pendingPlan:read")),
        retryProjectionSql,
        Effect.orDie,
      );
      return stored;
    });

  const appendBufferedProposedPlan = (
    threadId: ThreadId,
    planId: string,
    delta: string,
    createdAt: string,
  ) =>
    takeBufferedProposedPlan(planId).pipe(
      Effect.flatMap((existing) => {
        return Cache.set(bufferedProposedPlanById, planId, {
          threadId,
          text: `${existing?.text ?? ""}${delta}`,
          createdAt:
            existing?.createdAt && existing.createdAt.length > 0 ? existing.createdAt : createdAt,
        });
      }),
    );

  const clearBufferedProposedPlan = (planId: string) =>
    Effect.gen(function* () {
      if (stagedPlans.has(planId)) {
        yield* sql`DELETE FROM provider_pending_plans WHERE plan_id=${planId}`.pipe(
          Effect.mapError(toPersistenceSqlError("provider.pendingPlan:delete")),
          retryProjectionSql,
          Effect.orDie,
        );
        stagedPlans.delete(planId);
      }
      yield* Cache.invalidate(bufferedProposedPlanById, planId);
      pendingPlans.delete(planId);
      replayBarrier.release("plan:" + planId);
    });

  const persistPendingAssistantChunk = (key: MessageId, chunk: PendingAssistantChunk) =>
    Effect.gen(function* () {
      const delta = yield* readBufferedAssistantText(key);
      if (delta.length) {
        yield* dispatchProjection({
          type: "thread.message.assistant.delta",
          commandId: chunk.commandId,
          providerCursor: chunk.last,
          threadId: chunk.threadId,
          messageId: chunk.messageId,
          ...(chunk.turnId ? { turnId: chunk.turnId } : {}),
          createdAt: chunk.createdAt,
          delta,
        });
      }
      yield* clearBufferedAssistantText(key);
    });

  const flushCodexInterruption = (threadId: ThreadId, turnId: TurnId) =>
    Effect.gen(function* () {
      // Proposal completion has a separate handoff. Keep it available to the
      // normal ingestion path while it has no authoritative disposition.
      for (const plan of stagedPlans.values()) {
        if (plan.threadId === threadId) return false;
      }
      for (const plan of pendingPlans.values()) {
        if (plan.threadId === threadId) return false;
      }
      for (const plan of yield* Cache.values(bufferedProposedPlanById)) {
        if (plan.threadId === threadId) return false;
      }
      const chunks = [...pendingChunks].filter(
        ([, chunk]) => chunk.threadId === threadId && chunk.turnId === turnId,
      );
      for (const messageId of yield* getAssistantMessageIdsForTurn(threadId, turnId)) {
        const key = streamKey(threadId, messageId);
        // A native journal recovery can only commit text with a proven cursor.
        if (
          pendingChunks.get(key)?.turnId !== turnId &&
          (yield* readBufferedAssistantText(key)).length
        )
          return false;
      }
      for (const [key, chunk] of chunks) {
        if (!(yield* readBufferedAssistantText(key)).length) return false;
        yield* persistPendingAssistantChunk(key, chunk);
      }
      return true;
    });

  // Even one quiet partial answer must not pin a busy journal. Spill only
  // after sustained interleaving, serialized with the normal completion path.
  const releaseOldBuffers = (cursor: number) =>
    Effect.gen(function* () {
      const through = cursor - 128;
      if (through < replayBarrier.firstPending()) return;
      for (const [key, chunk] of pendingChunks) {
        if (chunk.first > through) break;
        yield* persistPendingAssistantChunk(key, chunk);
      }
      for (const [id, range] of pendingPlans) {
        if (range.first > through) break;
        const plan = yield* takeBufferedProposedPlan(id);
        if (!plan) continue;
        if (stagedPlans.size >= 256 && !stagedPlans.has(id)) break;
        yield* sql`INSERT INTO provider_pending_plans(plan_id,thread_id,through_cursor,markdown,created_at)
        VALUES(${id},${plan.threadId},${range.last},${plan.text},${plan.createdAt})
        ON CONFLICT(plan_id) DO UPDATE SET through_cursor=excluded.through_cursor,markdown=excluded.markdown
        WHERE excluded.through_cursor>provider_pending_plans.through_cursor`.pipe(
          Effect.mapError(toPersistenceSqlError("provider.pendingPlan:stage")),
          retryProjectionSql,
        );
        stagedPlans.set(id, { cursor: range.last, threadId: plan.threadId });
        yield* Cache.invalidate(bufferedProposedPlanById, id);
        pendingPlans.delete(id);
        replayBarrier.release("plan:" + id);
      }
    });

  const clearAssistantMessageState = (messageId: MessageId) =>
    Effect.all(
      [
        clearBufferedAssistantText(messageId),
        Cache.invalidate(streamedAssistantMessageIds, messageId),
        Cache.invalidate(assistantStreamCommitmentsByMessageId, messageId),
      ],
      { discard: true },
    );

  const flushBufferedAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const bufferedText = yield* readBufferedAssistantText(
        streamKey(input.threadId, input.messageId),
      );
      if (!hasRenderableAssistantText(bufferedText)) {
        yield* clearBufferedAssistantText(streamKey(input.threadId, input.messageId));
        return false;
      }

      yield* dispatchProjection({
        type: "thread.message.assistant.delta",
        commandId: providerCommandId(input.event, input.commandTag, input.messageId),
        ...providerCoverage(input.event),
        threadId: input.threadId,
        messageId: input.messageId,
        delta: bufferedText,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        createdAt: input.createdAt,
      });
      yield* clearBufferedAssistantText(streamKey(input.threadId, input.messageId));
      return true;
    });

  const flushBufferedAssistantMessagesForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const assistantMessageIds = yield* getAssistantMessageIdsForTurn(
        input.threadId,
        input.turnId,
      );
      const flushedMessageIds = new Set<MessageId>();
      yield* Effect.forEach(
        assistantMessageIds,
        (messageId) =>
          flushBufferedAssistantMessage({
            event: input.event,
            threadId: input.threadId,
            messageId,
            turnId: input.turnId,
            createdAt: input.createdAt,
            commandTag: input.commandTag,
          }).pipe(
            Effect.tap((flushed) =>
              flushed ? Effect.sync(() => flushedMessageIds.add(messageId)) : Effect.void,
            ),
          ),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      return flushedMessageIds;
    });

  const finalizeAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    fallbackText?: string;
    projectedText?: string;
    projectedStreaming?: boolean;
    hasProjectedMessage?: boolean;
    authoritativeFinalText?: string;
  }) =>
    Effect.gen(function* () {
      const bufferedText = yield* readBufferedAssistantText(
        streamKey(input.threadId, input.messageId),
      );
      if (input.authoritativeFinalText !== undefined) {
        if (
          !canRestoreAssistantText(
            `${input.projectedText ?? ""}${bufferedText}`,
            input.authoritativeFinalText,
          )
        ) {
          yield* Effect.logWarning("provider.assistantCompletion/textMismatch", {
            provider: input.event.provider,
            reason: "completion-diverged-from-observed-text",
          });
          return undefined;
        }

        const expectedAssistantProjection =
          input.projectedText !== undefined && input.projectedStreaming !== undefined
            ? { text: input.projectedText, streaming: input.projectedStreaming }
            : null;
        yield* dispatchProjection({
          type: "thread.message.assistant.complete",
          commandId: providerCommandId(input.event, "assistant-complete-exact", input.messageId),
          ...providerCoverage(input.event),
          threadId: input.threadId,
          messageId: input.messageId,
          finalText: input.authoritativeFinalText,
          ...(input.turnId ? { turnId: input.turnId, expectedAssistantProjection } : {}),
          createdAt: input.createdAt,
        });
        yield* clearAssistantMessageState(streamKey(input.threadId, input.messageId));
        return true;
      }

      const streamCommitment = yield* Cache.getOption(
        assistantStreamCommitmentsByMessageId,
        streamKey(input.threadId, input.messageId),
      );
      const streamObserved = Option.isSome(streamCommitment);
      const fallbackText = input.fallbackText;
      const fallbackPreservesObservedText =
        fallbackText !== undefined &&
        (streamObserved
          ? streamCommitment.value.matchesPrefixOf(fallbackText)
          : fallbackText.startsWith(`${input.projectedText ?? ""}${bufferedText}`));
      const canonicalFinalText = fallbackPreservesObservedText ? fallbackText : undefined;
      if (
        streamObserved &&
        hasRenderableAssistantText(fallbackText) &&
        canonicalFinalText === undefined
      ) {
        // A lossy provider mapping (even trimming a final newline) can make an
        // otherwise authoritative completion fail this exact-text boundary.
        // Keep the strict commitment check and make the refusal observable
        // without retaining provider text, digests or conversation identities.
        // This is completion-only, not per-token work; consuming the commitment
        // below and canonical-event deduplication bound repeated observations.
        yield* Effect.logWarning("provider.assistantCompletion/textMismatch", {
          provider: input.event.provider,
          reason:
            fallbackText!.length < streamCommitment.value.codeUnitLength
              ? "completion-shorter-than-stream"
              : "completion-prefix-mismatch",
          streamedCodeUnits: streamCommitment.value.codeUnitLength,
          completionCodeUnits: fallbackText!.length,
        });
      }
      const text = completedAssistantTextDelta({
        bufferedText,
        fallbackText: input.fallbackText,
        projectedText: input.projectedText,
        streamObserved,
      });
      const hasRenderableText = hasRenderableAssistantText(text);
      const hasCanonicalFinalText = hasRenderableAssistantText(canonicalFinalText);

      if (hasRenderableText) {
        yield* dispatchProjection({
          type: "thread.message.assistant.delta",
          commandId: providerCommandId(input.event, input.finalDeltaCommandTag, input.messageId),
          ...providerCoverage(input.event),
          threadId: input.threadId,
          messageId: input.messageId,
          delta: text,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
        });
        yield* clearBufferedAssistantText(streamKey(input.threadId, input.messageId));
      }

      const completed = input.hasProjectedMessage || hasRenderableText || hasCanonicalFinalText;
      if (completed) {
        yield* dispatchProjection({
          type: "thread.message.assistant.complete",
          commandId: providerCommandId(input.event, input.commandTag, input.messageId),
          ...providerCoverage(input.event),
          threadId: input.threadId,
          messageId: input.messageId,
          ...(canonicalFinalText !== undefined ? { finalText: canonicalFinalText } : {}),
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
        });
      }
      yield* clearAssistantMessageState(streamKey(input.threadId, input.messageId));
      return completed;
    });

  const finalizeActiveAssistantSegmentForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    hasProjectedMessage: boolean;
    flushedMessageIds?: ReadonlySet<MessageId>;
  }) =>
    Effect.gen(function* () {
      const activeSegments = yield* getActiveAssistantSegmentsForTurn(input.threadId, input.turnId);
      yield* Effect.forEach(
        activeSegments,
        ([channelKey, state]) => {
          const activeMessageId = state.activeMessageId;
          if (!activeMessageId) {
            return Effect.void;
          }
          return Effect.gen(function* () {
            yield* finalizeAssistantMessage({
              event: input.event,
              threadId: input.threadId,
              messageId: activeMessageId,
              turnId: input.turnId,
              createdAt: input.createdAt,
              commandTag: input.commandTag,
              finalDeltaCommandTag: input.finalDeltaCommandTag,
              hasProjectedMessage:
                input.hasProjectedMessage ||
                (input.flushedMessageIds?.has(activeMessageId) ?? false),
            });
            yield* forgetAssistantMessageId(input.threadId, input.turnId, activeMessageId);
            yield* setAssistantSegmentStateForChannel(input.threadId, input.turnId, channelKey, {
              ...state,
              activeMessageId: null,
            });
          });
        },
        { concurrency: 1, discard: true },
      );
    });

  const finalizeActiveAssistantSegmentBeforeItemSwitch = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
  }) =>
    Effect.gen(function* () {
      if (!assistantSegmentHasStableItemKey(input.event)) {
        return;
      }

      const state = yield* getAssistantSegmentStateForEvent(
        input.threadId,
        input.turnId,
        input.event,
      );
      if (
        Option.isNone(state) ||
        !state.value.activeMessageId ||
        state.value.baseKey === assistantSegmentBaseKeyFromEvent(input.event)
      ) {
        return;
      }

      const detailedThread = yield* resolveThreadDetail(input.threadId);
      const activeMessageId = state.value.activeMessageId;
      yield* finalizeAssistantMessage({
        event: input.event,
        threadId: input.threadId,
        messageId: activeMessageId,
        turnId: input.turnId,
        createdAt: input.createdAt,
        commandTag: "assistant-complete-on-item-switch",
        finalDeltaCommandTag: "assistant-delta-finalize-on-item-switch",
        hasProjectedMessage:
          detailedThread?.messages.some((message) => message.id === activeMessageId) ?? false,
      });
      yield* forgetAssistantMessageId(input.threadId, input.turnId, activeMessageId);
    });

  const upsertProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<{
      id: string;
      createdAt: string;
      implementedAt: string | null;
      implementationThreadId: ThreadId | null;
    }>;
    planId: string;
    turnId?: TurnId;
    planMarkdown: string | undefined;
    createdAt: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      const planMarkdown = normalizeProposedPlanMarkdown(input.planMarkdown);
      if (!planMarkdown) {
        yield* clearBufferedProposedPlan(input.planId);
        return;
      }

      const existingPlan = findProposedPlanById(input.threadProposedPlans, input.planId);
      yield* dispatchProjection({
        type: "thread.proposed-plan.upsert",
        commandId: providerCommandId(input.event, "proposed-plan-upsert", input.planId),
        threadId: input.threadId,
        proposedPlan: {
          id: input.planId,
          turnId: input.turnId ?? null,
          planMarkdown,
          implementedAt: existingPlan?.implementedAt ?? null,
          implementationThreadId: existingPlan?.implementationThreadId ?? null,
          createdAt: existingPlan?.createdAt ?? input.createdAt,
          updatedAt: input.updatedAt,
        },
        createdAt: input.updatedAt,
      });
    });

  const finalizeBufferedProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<{
      id: string;
      createdAt: string;
      implementedAt: string | null;
      implementationThreadId: ThreadId | null;
    }>;
    planId: string;
    turnId?: TurnId;
    fallbackMarkdown?: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      const bufferedPlan = yield* takeBufferedProposedPlan(input.planId);
      const bufferedMarkdown = normalizeProposedPlanMarkdown(bufferedPlan?.text);
      const fallbackMarkdown = normalizeProposedPlanMarkdown(input.fallbackMarkdown);
      const planMarkdown = bufferedMarkdown ?? fallbackMarkdown;
      if (!planMarkdown) {
        yield* clearBufferedProposedPlan(input.planId);
        return;
      }

      yield* upsertProposedPlan({
        event: input.event,
        threadId: input.threadId,
        threadProposedPlans: input.threadProposedPlans,
        planId: input.planId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        planMarkdown,
        createdAt:
          bufferedPlan?.createdAt && bufferedPlan.createdAt.length > 0
            ? bufferedPlan.createdAt
            : input.updatedAt,
        updatedAt: input.updatedAt,
      });
      yield* clearBufferedProposedPlan(input.planId);
    });

  const clearTurnStateForSession = (threadId: ThreadId, onlyTurn?: TurnId) =>
    Effect.gen(function* () {
      const prefix = `${JSON.stringify(threadId)}:`;
      const matchesTurn = (key: string) =>
        onlyTurn ? key === providerTurnKey(threadId, onlyTurn) : key.startsWith(prefix);
      const turnKeys = Array.from(yield* Cache.keys(turnMessageIdsByTurnKey));
      const assistantSegmentKeys = Array.from(yield* Cache.keys(assistantSegmentStateByTurnKey));
      const proposedPlanKeys = new Set([
        ...(yield* Cache.keys(bufferedProposedPlanById)),
        ...stagedPlans.keys(),
      ]);
      yield* Effect.forEach(
        turnKeys,
        (key) =>
          Effect.gen(function* () {
            if (!matchesTurn(key)) {
              return;
            }

            const messageIds = yield* Cache.getOption(turnMessageIdsByTurnKey, key);
            if (Option.isSome(messageIds)) {
              yield* Effect.forEach(
                messageIds.value,
                (id) => clearAssistantMessageState(streamKey(threadId, id)),
                {
                  concurrency: 1,
                },
              ).pipe(Effect.asVoid);
            }

            yield* Cache.invalidate(turnMessageIdsByTurnKey, key);
          }),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        assistantSegmentKeys,
        (key) =>
          matchesTurn(key) ? Cache.invalidate(assistantSegmentStateByTurnKey, key) : Effect.void,
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      for (const key of proposedPlanKeys) {
        if (onlyTurn && key !== proposedPlanIdForTurn(threadId, onlyTurn)) continue;
        const owner =
          stagedPlans.get(key)?.threadId ??
          Option.getOrUndefined(yield* Cache.getOption(bufferedProposedPlanById, key))?.threadId;
        if (owner === threadId) yield* clearBufferedProposedPlan(key);
      }
    });

  const getSourceProposedPlanReferenceForPendingTurnStart = Effect.fn(
    "getSourceProposedPlanReferenceForPendingTurnStart",
  )(function* (threadId: ThreadId) {
    const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
      threadId,
    });
    if (Option.isNone(pendingTurnStart)) {
      return null;
    }

    const sourceThreadId = pendingTurnStart.value.sourceProposedPlanThreadId;
    const sourcePlanId = pendingTurnStart.value.sourceProposedPlanId;
    if (sourceThreadId === null || sourcePlanId === null) {
      return null;
    }

    return {
      sourceThreadId,
      sourcePlanId,
    } as const;
  });

  const runtimeOwnsEventTurn = Effect.fn("runtimeOwnsEventTurn")(function* (
    event: ProviderRuntimeEvent,
    eventTurnId: TurnId | undefined,
    projectedSession: OrchestrationThread["session"],
  ) {
    if (eventTurnId === undefined) return false;
    const defaultInstanceId = defaultInstanceIdForDriver(event.provider);
    const instanceId =
      event.providerInstanceId ??
      (projectedSession?.providerName === event.provider
        ? projectedSession.providerInstanceId
        : undefined) ??
      defaultInstanceId;
    return yield* providerService.listSessionsInventory().pipe(
      Effect.map(
        ({ available, sessions }) =>
          available &&
          sessions.some(
            (session) =>
              session.threadId === event.threadId &&
              session.provider === event.provider &&
              (session.providerInstanceId ?? defaultInstanceId) === instanceId &&
              sameId(session.activeTurnId, eventTurnId),
          ),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("provider runtime ingestion could not verify live turn ownership", {
              eventId: event.eventId,
              eventType: event.type,
              threadId: event.threadId,
              projectedActiveTurnId: projectedSession?.activeTurnId ?? null,
              eventTurnId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
      ),
    );
  });

  const markSourceProposedPlanImplemented = Effect.fn("markSourceProposedPlanImplemented")(
    function* (
      sourceThreadId: ThreadId,
      sourcePlanId: OrchestrationProposedPlanId,
      implementationThreadId: ThreadId,
      implementedAt: string,
    ) {
      const sourceThread = yield* resolveThreadDetail(sourceThreadId);
      const sourcePlan = sourceThread?.proposedPlans.find((entry) => entry.id === sourcePlanId);
      if (!sourceThread || !sourcePlan || sourcePlan.implementedAt !== null) {
        return;
      }

      yield* dispatchProjection({
        type: "thread.proposed-plan.upsert",
        commandId: CommandId.make(
          `provider:source-proposed-plan-implemented:${implementationThreadId}:${crypto.randomUUID()}`,
        ),
        threadId: sourceThread.id,
        proposedPlan: {
          ...sourcePlan,
          implementedAt,
          implementationThreadId,
          updatedAt: implementedAt,
        },
        createdAt: implementedAt,
      });
    },
  );

  type DeferredTerminalTurnSessionSet = {
    current: Extract<OrchestrationCommand, { readonly type: "thread.session.set" }> | null;
  };

  const dispatchSessionProjection = (
    command: NonNullable<DeferredTerminalTurnSessionSet["current"]>,
  ) =>
    dispatchProjection(command).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (command.expectedTerminalOwner && command.session.status === "interrupted") {
            interruptedGoalThreadIds.add(command.threadId);
          }
        }),
      ),
      Effect.catchIf(
        (error) =>
          command.expectedTerminalOwner !== undefined &&
          ((error._tag === "OrchestrationCommandInvariantError" &&
            error.detail === TERMINAL_OWNER_CHANGED) ||
            (error._tag === "OrchestrationCommandPreviouslyRejectedError" &&
              error.detail.endsWith(TERMINAL_OWNER_CHANGED))),
        () =>
          Effect.sync(() => {
            replayGap = true;
          }),
      ),
    );

  const processRuntimeEventInto = (
    event: ProviderRuntimeEvent,
    deferredCompletedTurnSessionSet: DeferredTerminalTurnSessionSet,
  ) =>
    Effect.gen(function* () {
      const thread = yield* resolveThreadShell(event.threadId);
      if (!thread) return;

      let loadedThreadDetail: OrchestrationThread | null | undefined;
      const getLoadedThreadDetail = () =>
        Effect.gen(function* () {
          if (loadedThreadDetail !== undefined) {
            return loadedThreadDetail;
          }
          loadedThreadDetail = (yield* resolveThreadDetail(thread.id)) ?? null;
          return loadedThreadDetail;
        });

      const now = event.createdAt;
      const eventTurnId = toTurnId(event.turnId);
      const activeTurnId = thread.session?.activeTurnId ?? null;
      const currentTurnId = activeTurnId ?? thread.latestTurn?.turnId;
      const supersededTurn =
        eventTurnId !== undefined && currentTurnId != null && !sameId(eventTurnId, currentTurnId);

      const session = thread.session;
      if (
        session &&
        (event.type === "session.exited" ||
          event.type === "turn.aborted" ||
          event.type === "turn.completed")
      ) {
        const defaultId = defaultInstanceIdForDriver(event.provider);
        const expectedInstanceId = session.providerInstanceId ?? defaultId;
        const eventInstanceId =
          event.providerInstanceId ??
          (event.type === "turn.completed" ? expectedInstanceId : defaultId);
        if (session.providerName !== event.provider || eventInstanceId !== expectedInstanceId) {
          replayGap = true;
          return;
        }
      }
      if (event.type === "session.exited" || event.type === "turn.aborted") {
        if (
          event.type === "session.exited" &&
          activeTurnId &&
          eventTurnId &&
          eventTurnId !== activeTurnId
        )
          return;
        if (!eventTurnId || (event.type === "session.exited" && activeTurnId === null)) {
          // A bare exit can arrive from a retired process after its successor
          // becomes ready. Only an absent or terminal live session corroborates it.
          const inventory = yield* providerService.listSessionsInventory();
          if (
            !inventory.available ||
            inventory.sessions.some(
              (live) =>
                live.threadId === thread.id &&
                (live.activeTurnId != null ||
                  live.status === "running" ||
                  live.status === "connecting" ||
                  (live.status === "ready" &&
                    (event.type === "session.exited" ||
                      !(Date.parse(live.createdAt) < Date.parse(now))))),
            )
          ) {
            replayGap = true;
            return;
          }

          // Inventory does not freeze projection writes from the command reactor.
          const currentThread = yield* resolveThreadShell(thread.id);
          const currentSession = currentThread?.session;
          if (
            !currentThread ||
            currentSession?.updatedAt !== session?.updatedAt ||
            currentSession?.providerName !== session?.providerName ||
            currentSession?.providerInstanceId !== session?.providerInstanceId ||
            currentSession?.status !== session?.status ||
            currentSession?.activeTurnId !== session?.activeTurnId ||
            currentThread.latestTurn?.turnId !== thread.latestTurn?.turnId ||
            currentThread.latestTurn?.state !== thread.latestTurn?.state
          ) {
            replayGap = true;
            return;
          }
        }
      }

      if (event.type === "thread.goal.updated" || event.type === "thread.goal.cleared") {
        const goalIsActive =
          event.type === "thread.goal.updated" && event.payload.goal.status === "active";
        if (goalIsActive) {
          activeGoalThreadIds.add(thread.id);
        } else {
          activeGoalThreadIds.delete(thread.id);
        }
        yield* dispatchProjection({
          type: "thread.goal.sync",
          commandId: providerCommandId(event, "thread-goal-sync"),
          threadId: thread.id,
          goal: event.type === "thread.goal.updated" ? event.payload.goal : null,
          createdAt: now,
        });
        const currentSession = thread.session;
        if (currentSession !== null && activeTurnId === null) {
          const nextStatus =
            goalIsActive &&
            (currentSession.status === "ready" ||
              (currentSession.status === "interrupted" && !interruptedGoalThreadIds.has(thread.id)))
              ? ("starting" as const)
              : !goalIsActive && currentSession.status === "starting"
                ? ("ready" as const)
                : null;
          if (nextStatus !== null) {
            yield* dispatchProjection({
              type: "thread.session.set",
              commandId: providerCommandId(event, "thread-goal-session-state"),
              threadId: thread.id,
              session: {
                ...currentSession,
                status: nextStatus,
                activeTurnId: null,
                lastError: null,
                updatedAt: now,
              },
              createdAt: now,
            });
          }
        }
      }

      // The latest turn can be stale after a concurrent start correction.
      // With no active pointer, require exact live proof to override history.
      const conflictingTerminal =
        supersededTurn && (event.type === "turn.aborted" || event.type === "turn.completed");
      const ownsUntrackedTurn =
        conflictingTerminal &&
        activeTurnId === null &&
        (yield* runtimeOwnsEventTurn(event, eventTurnId, thread.session));
      if (conflictingTerminal && !ownsUntrackedTurn && activeTurnId === null) replayGap = true;

      const activeGoalContinuationExpected =
        activeGoalThreadIds.has(thread.id) && !interruptedGoalThreadIds.has(thread.id);

      const terminalTurnRecovery =
        event.type === "turn.started" &&
        event.raw?.source === "codex.app-server.notification" &&
        event.raw.method === "codex.aggregateTurn/reopened"
          ? ("live-provider-continuation" as const)
          : undefined;
      let pendingTurnStartForThread: boolean | undefined;
      const hasPendingTurnStartForThread = () =>
        Effect.gen(function* () {
          if (pendingTurnStartForThread !== undefined) {
            return pendingTurnStartForThread;
          }
          const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
            threadId: thread.id,
          });
          pendingTurnStartForThread = Option.isSome(pendingTurnStart);
          return pendingTurnStartForThread;
        });

      const conflictsWithActiveTurn =
        activeTurnId !== null && eventTurnId !== undefined && !sameId(activeTurnId, eventTurnId);
      const missingTurnForActiveTurn = activeTurnId !== null && eventTurnId === undefined;
      const conflictingEventCanRepairActiveTurn =
        conflictsWithActiveTurn &&
        eventTurnId !== undefined &&
        (event.type === "turn.started" || runtimeEventCarriesActiveTurnWork(event));
      // Use a fresh exact-turn check only where the live runtime needs to prove
      // ownership. A conflict check can also authorize plan attribution for
      // this event. Later events must establish ownership again.
      const providerRuntimeOwnsConflictingTurn = conflictingEventCanRepairActiveTurn
        ? yield* runtimeOwnsEventTurn(event, eventTurnId, thread.session)
        : false;

      const shouldApplyThreadLifecycle = (() => {
        if (conflictingTerminal && !ownsUntrackedTurn) {
          return false;
        }
        if (!STRICT_PROVIDER_LIFECYCLE_GUARD) {
          return true;
        }
        switch (event.type) {
          case "session.exited":
            return true;
          case "session.started":
          case "thread.started":
            return true;
          case "thread.state.changed":
            return eventTurnId === undefined || !conflictsWithActiveTurn;
          case "turn.started":
            // Codex `turn/start` returns a submission ACK before the app-server
            // event stream has established the concrete active turn. On resume
            // or restart, that ACK turn id can differ from the later
            // `turn/started` notification that Codex itself reports as active.
            // When the provider runtime directory agrees with the conflicting
            // notification, treat the notification as authoritative and repair
            // the projected active turn instead of keeping Cafe pinned to the
            // provisional ACK. This follows the CLI/TUI model: local request
            // ACKs are not provider lifecycle truth.
            return !conflictsWithActiveTurn || providerRuntimeOwnsConflictingTurn;
          case "turn.aborted":
            return true;
          case "turn.completed":
            if (conflictsWithActiveTurn || missingTurnForActiveTurn) {
              return false;
            }
            // Only the active turn may close the lifecycle state.
            if (activeTurnId !== null && eventTurnId !== undefined) {
              return sameId(activeTurnId, eventTurnId);
            }
            // If no active turn is tracked, accept completion scoped to this thread.
            return true;
          default:
            return true;
        }
      })();
      if (event.type === "turn.started" && shouldApplyThreadLifecycle) {
        // Only an accepted concrete provider turn may release a cancellation
        // barrier. Replayed or conflicting turn.started events are content
        // history, not fresh user intent.
        interruptedGoalThreadIds.delete(thread.id);
      }
      const pendingSourcePlan =
        event.type === "turn.started" && shouldApplyThreadLifecycle && eventTurnId !== undefined
          ? yield* getSourceProposedPlanReferenceForPendingTurnStart(thread.id)
          : null;
      const acceptedTurnStartedSourcePlan =
        pendingSourcePlan !== null &&
        (conflictingEventCanRepairActiveTurn
          ? providerRuntimeOwnsConflictingTurn
          : yield* runtimeOwnsEventTurn(event, eventTurnId, thread.session))
          ? pendingSourcePlan
          : null;
      const sessionRelevantThreadState =
        event.type === "thread.state.changed" &&
        runtimeThreadStateAffectsSession(event.payload.state)
          ? event.payload.state
          : undefined;
      const eventMatchesTrackedActiveTurn =
        activeTurnId !== null && eventTurnId !== undefined && sameId(activeTurnId, eventTurnId);
      // Replay/backfill streams can legitimately contain content/tool events
      // for a turn that projections have already closed. Preserve the content
      // later in this function, but do not reopen session lifecycle state from
      // those ambiguous events. Codex aggregate child continuation is the one
      // explicit exception: CodexSessionRuntime emits a synthetic turn.started
      // carrying `terminalTurnRecovery` only after observing live child-channel
      // work in the same runtime, so projectors can distinguish it from stale
      // reconnect snapshots.
      const eventCarriesActiveTurnWork =
        eventTurnId !== undefined &&
        runtimeEventCarriesActiveTurnWork(event) &&
        (eventMatchesTrackedActiveTurn || providerRuntimeOwnsConflictingTurn);
      // Once turn.started has made the provider turn active, token/tool
      // notifications are runtime progress facts, not session heartbeats that
      // need another durable thread.session-set. Writing a session-set for
      // every Codex token made long streams dominate SQLite and renderer
      // projection work, unlike the upstream CLI which consumes those deltas
      // directly without persisting per-token lifecycle state.
      const shouldRefreshSessionForActiveTurnWork =
        eventCarriesActiveTurnWork &&
        (thread.session?.status !== "running" ||
          (thread.session?.lastError ?? null) !== null ||
          providerRuntimeOwnsConflictingTurn);

      if (event.type === "turn.aborted" || event.type === "session.exited") {
        const interruptedTurn = eventTurnId ?? activeTurnId;
        if (interruptedTurn) {
          const ids = yield* getAssistantMessageIdsForTurn(thread.id, interruptedTurn);
          for (const messageId of ids) {
            const detailed = yield* getLoadedThreadDetail();
            yield* finalizeAssistantMessage({
              event,
              threadId: thread.id,
              messageId,
              turnId: interruptedTurn,
              createdAt: now,
              commandTag: "assistant-complete-on-interruption",
              finalDeltaCommandTag: "assistant-delta-on-interruption",
              hasProjectedMessage:
                detailed !== null && findMessageById(detailed.messages, messageId) !== undefined,
            });
          }
        }
      }

      if (
        event.type === "session.started" ||
        event.type === "session.state.changed" ||
        event.type === "session.exited" ||
        event.type === "thread.started" ||
        sessionRelevantThreadState !== undefined ||
        shouldRefreshSessionForActiveTurnWork ||
        event.type === "turn.started" ||
        event.type === "turn.aborted" ||
        event.type === "turn.completed"
      ) {
        const mayResolveSessionReadyBeforeTurnStart =
          (event.type === "session.state.changed" && event.payload.state === "ready") ||
          event.type === "session.started" ||
          event.type === "thread.started" ||
          (event.type === "thread.state.changed" && sessionRelevantThreadState === "idle");
        const hasPendingTurnStart =
          mayResolveSessionReadyBeforeTurnStart && activeTurnId === null
            ? yield* hasPendingTurnStartForThread()
            : false;
        const nextActiveTurnId =
          event.type === "turn.started"
            ? (eventTurnId ?? null)
            : shouldRefreshSessionForActiveTurnWork
              ? (eventTurnId ?? null)
              : event.type === "thread.state.changed"
                ? sessionRelevantThreadState === "active"
                  ? (eventTurnId ??
                    activeTurnId ??
                    (thread.latestTurn?.state === "running" ? thread.latestTurn.turnId : null))
                  : sessionRelevantThreadState === "idle"
                    ? activeTurnId
                    : null
                : event.type === "turn.aborted" ||
                    event.type === "turn.completed" ||
                    event.type === "session.exited"
                  ? null
                  : activeTurnId;
        const status = (() => {
          switch (event.type) {
            case "session.state.changed": {
              const runtimeStatus = orchestrationSessionStatusFromRuntimeState(event.payload.state);
              return runtimeStatus === "ready" && hasPendingTurnStart ? "starting" : runtimeStatus;
            }
            case "thread.state.changed":
              if (
                sessionRelevantThreadState === "idle" &&
                interruptedGoalThreadIds.has(thread.id)
              ) {
                return "interrupted";
              }
              if (sessionRelevantThreadState === "idle" && nextActiveTurnId !== null) {
                return "running";
              }
              if (
                sessionRelevantThreadState === "idle" &&
                activeGoalContinuationExpected &&
                event.provider === "codex"
              ) {
                return "starting";
              }
              if (sessionRelevantThreadState === "idle" && hasPendingTurnStart) {
                return "starting";
              }
              return orchestrationSessionStatusFromRuntimeThreadState(sessionRelevantThreadState!);
            case "content.delta":
            case "turn.proposed.delta":
            case "item.started":
            case "item.updated":
            case "task.started":
            case "task.progress":
            case "hook.started":
            case "hook.progress":
            case "tool.progress":
              return "running";
            case "turn.started":
              return "running";
            case "session.exited":
              return "stopped";
            case "turn.aborted":
              return "interrupted";
            case "turn.completed": {
              const turnState = normalizeRuntimeTurnState(event.payload.state);
              if (turnState === "failed") {
                return "error";
              }
              if (turnState === "interrupted" || turnState === "cancelled") {
                return "interrupted";
              }
              return activeGoalContinuationExpected && event.provider === "codex"
                ? "starting"
                : "ready";
            }
            case "session.started":
            case "thread.started":
              // Provider thread/session start notifications can arrive during an
              // active turn; preserve turn-running state in that case.
              if (hasPendingTurnStart) {
                return "starting";
              }
              return activeTurnId !== null ? "running" : "ready";
          }
          return thread.session?.status ?? "ready";
        })();
        const lastError =
          event.type === "session.state.changed" && event.payload.state === "error"
            ? (event.payload.reason ?? thread.session?.lastError ?? "Provider session error")
            : event.type === "thread.state.changed" && sessionRelevantThreadState === "error"
              ? (thread.session?.lastError ?? "Provider thread error")
              : event.type === "turn.aborted"
                ? event.payload.reason
                : event.type === "turn.completed" &&
                    normalizeRuntimeTurnState(event.payload.state) === "failed"
                  ? (event.payload.errorMessage ?? thread.session?.lastError ?? "Turn failed")
                  : status === "ready" || status === "starting"
                    ? null
                    : (thread.session?.lastError ?? null);

        if (shouldApplyThreadLifecycle) {
          if (event.type === "turn.started" && acceptedTurnStartedSourcePlan !== null) {
            yield* markSourceProposedPlanImplemented(
              acceptedTurnStartedSourcePlan.sourceThreadId,
              acceptedTurnStartedSourcePlan.sourcePlanId,
              thread.id,
              now,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "provider runtime ingestion failed to mark source proposed plan",
                  {
                    eventId: event.eventId,
                    eventType: event.type,
                    cause: Cause.pretty(cause),
                  },
                ),
              ),
            );
          }

          const providerInstanceId =
            event.providerInstanceId ??
            (thread.session?.providerName === event.provider
              ? thread.session.providerInstanceId
              : undefined);
          const sessionSetCommand = {
            type: "thread.session.set",
            commandId: providerCommandId(event, "thread-session-set"),
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status,
              providerName: event.provider,
              ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              activeTurnId: nextActiveTurnId,
              lastError,
              updatedAt: now,
            },
            ...(terminalTurnRecovery ? { terminalTurnRecovery } : {}),
            ...(event.type === "session.exited" ||
            event.type === "turn.aborted" ||
            event.type === "turn.completed"
              ? {
                  expectedTerminalOwner: {
                    session: thread.session,
                    latestTurnId: thread.latestTurn?.turnId ?? null,
                  },
                }
              : {}),
            createdAt: now,
          } satisfies Extract<OrchestrationCommand, { readonly type: "thread.session.set" }>;

          if (event.type === "turn.completed") {
            // Auto Nudge authority is completion-triggered. Publish that
            // terminal boundary only after this same runtime event has
            // finalized buffered assistant text and its derived activities,
            // so the renderer cannot enqueue an automated send in the middle
            // of completion ingestion. This is event ordering, not a timer.
            deferredCompletedTurnSessionSet.current = sessionSetCommand;
          } else {
            yield* dispatchSessionProjection(sessionSetCommand);
          }
        }
      }

      const assistantDelta =
        event.type === "content.delta" && event.payload.streamKind === "assistant_text"
          ? event.payload.delta
          : undefined;
      const proposedPlanDelta =
        event.type === "turn.proposed.delta" ? event.payload.delta : undefined;

      if (assistantDelta && assistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          yield* finalizeActiveAssistantSegmentBeforeItemSwitch({
            event,
            threadId: thread.id,
            turnId,
            createdAt: now,
          });
        }
        const assistantMessageId = yield* getOrCreateAssistantMessageId({
          threadId: thread.id,
          event,
          ...(turnId ? { turnId } : {}),
        });
        if (turnId) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }

        const bufferKey = streamKey(thread.id, assistantMessageId);
        const delivery = readProviderDaemonRuntimeEventCursor(event);
        if (delivery !== undefined && delivery <= replayCoverageThrough) {
          const covered = yield* sql`SELECT 1 FROM provider_assistant_projection_cursors
            WHERE thread_id=${thread.id} AND message_id=${assistantMessageId} AND through_cursor>=${delivery}`.pipe(
            Effect.mapError(toPersistenceSqlError("provider.assistantCoverage:read")),
            retryProjectionSql,
          );
          if (covered.length) return;
        }
        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        if (assistantDeliveryMode === "buffered") {
          const spillChunk = yield* appendBufferedAssistantText(bufferKey, assistantDelta);
          if (spillChunk.length > 0) {
            yield* dispatchProjection({
              type: "thread.message.assistant.delta",
              commandId: providerCommandId(
                event,
                "assistant-delta-buffer-spill",
                assistantMessageId,
              ),
              ...providerCoverage(event),
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: spillChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
            yield* clearBufferedAssistantText(bufferKey);
          }
        } else {
          const streamingChunk = yield* appendStreamingAssistantText(bufferKey, assistantDelta);
          if (streamingChunk.length > 0) {
            yield* dispatchProjection({
              type: "thread.message.assistant.delta",
              commandId: providerCommandId(event, "assistant-delta", assistantMessageId),
              ...providerCoverage(event),
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: streamingChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
            yield* clearBufferedAssistantText(bufferKey);
          }
        }
        const cursor = readProviderDaemonRuntimeEventCursor(event);
        if (cursor !== undefined) {
          if (Option.isSome(yield* Cache.getOption(bufferedAssistantTextByMessageId, bufferKey))) {
            replayBarrier.hold(bufferKey, cursor);
            pendingChunks.set(bufferKey, {
              first: pendingChunks.get(bufferKey)?.first ?? cursor,
              last: cursor,
              commandId: providerCommandId(event, "assistant-pressure-spill", assistantMessageId),
              threadId: thread.id,
              messageId: assistantMessageId,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          } else {
            pendingChunks.delete(bufferKey);
            replayBarrier.release(bufferKey);
          }
        }
        // Record the provider stream only after its buffer/update dispatch has
        // succeeded. Completion can then consolidate against what this worker
        // actually accepted, independent of SQL projection lag.
        yield* recordAssistantStreamText(bufferKey, assistantDelta);
      }

      const pauseForUserTurnId =
        event.type === "request.opened" || event.type === "user-input.requested"
          ? toTurnId(event.turnId)
          : undefined;
      if (pauseForUserTurnId) {
        const detailedThread = yield* getLoadedThreadDetail();
        const flushedMessageIds = yield* flushBufferedAssistantMessagesForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-delta-flush-on-request-opened"
              : "assistant-delta-flush-on-user-input-requested",
        });
        yield* finalizeActiveAssistantSegmentForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-complete-on-request-opened"
              : "assistant-complete-on-user-input-requested",
          finalDeltaCommandTag:
            event.type === "request.opened"
              ? "assistant-delta-finalize-on-request-opened"
              : "assistant-delta-finalize-on-user-input-requested",
          hasProjectedMessage:
            detailedThread !== null &&
            hasAssistantMessageForTurn(detailedThread.messages, pauseForUserTurnId, {
              streamingOnly: true,
            }),
          flushedMessageIds,
        });
      }

      if (proposedPlanDelta && proposedPlanDelta.length > 0) {
        const planId = proposedPlanIdFromEvent(event, thread.id);
        const cursor = readProviderDaemonRuntimeEventCursor(event);
        if (cursor === undefined || cursor > (stagedPlans.get(planId)?.cursor ?? 0)) {
          yield* appendBufferedProposedPlan(thread.id, planId, proposedPlanDelta, now);
          if (cursor !== undefined) {
            pendingPlans.set(planId, {
              first: pendingPlans.get(planId)?.first ?? cursor,
              last: cursor,
              threadId: thread.id,
            });
            replayBarrier.hold("plan:" + planId, cursor);
          }
        }
      }

      const assistantCompletion =
        event.type === "item.completed" &&
        event.payload.itemType === "assistant_message" &&
        !assistantCompletionTextUnavailable(event)
          ? {
              messageId: MessageId.make(
                `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
              ),
              fallbackText: assistantCompletionTextFromRuntimeEvent(event),
            }
          : undefined;
      const proposedPlanCompletion =
        event.type === "turn.proposed.completed"
          ? {
              planId: proposedPlanIdFromEvent(event, thread.id),
              turnId: toTurnId(event.turnId),
              planMarkdown: event.payload.planMarkdown,
            }
          : undefined;

      let childReply: OrchestrationThreadActivity | undefined;
      const sessionProviderInstanceId = thread.session?.providerInstanceId;
      const matchesSessionProvider =
        thread.session?.providerName === event.provider &&
        sessionProviderInstanceId !== undefined &&
        sessionProviderInstanceId === event.providerInstanceId;
      if (
        assistantCompletion &&
        (event.providerInstanceId === undefined ||
          sessionProviderInstanceId === undefined ||
          matchesSessionProvider)
      ) {
        const detailedThread = yield* getLoadedThreadDetail();
        const messages = detailedThread?.messages ?? [];
        const turnId = toTurnId(event.turnId);
        const activeAssistantMessageId = turnId
          ? yield* getMatchingActiveAssistantMessageIdForEvent(thread.id, turnId, event)
          : Option.none<MessageId>();
        const assistantMessageId = Option.getOrElse(
          activeAssistantMessageId,
          () => assistantCompletion.messageId,
        );
        const existingAssistantMessage = findMessageById(messages, assistantMessageId);
        const shouldSkipDuplicateSnapshotCompletion =
          Option.isNone(activeAssistantMessageId) &&
          turnId !== undefined &&
          existingAssistantMessage === undefined &&
          isCodexSnapshotBackfillEvent(event) &&
          hasSameTurnAssistantTextMessage(messages, {
            turnId,
            text: assistantCompletion.fallbackText,
            excludeMessageId: assistantMessageId,
          });
        const matchesMessageTurn =
          existingAssistantMessage === undefined ||
          (existingAssistantMessage.role === "assistant" &&
            existingAssistantMessage.turnId === (turnId ?? null));
        const splitSegments =
          turnId !== undefined &&
          hasSplitAssistantSegments(messages, turnId, assistantCompletion.messageId);
        const earlierCodexTurn =
          event.provider === "codex" &&
          turnId !== undefined &&
          existingAssistantMessage?.streaming !== false &&
          !eventMatchesTrackedActiveTurn &&
          Option.isNone(activeAssistantMessageId) &&
          !isCodexSnapshotBackfillEvent(event)
            ? yield* projectionTurnRepository.getByTurnId({ threadId: thread.id, turnId })
            : Option.none();
        const isHistorical =
          existingAssistantMessage?.streaming === false ||
          (Option.isSome(earlierCodexTurn) && earlierCodexTurn.value.state !== "running");
        const historicalFinal =
          isHistorical && turnId && matchesSessionProvider
            ? selectHistoricalAssistantFinalText({
                event,
                threadId: thread.id,
                turnId,
                provider: event.provider,
                providerInstanceId: sessionProviderInstanceId,
                message: existingAssistantMessage,
                hasSplitSegments: splitSegments,
              })
            : undefined;
        const liveFinalText =
          !isHistorical &&
          !splitSegments &&
          isAuthoritativeCodexAssistantCompletion(event, assistantMessageId)
            ? assistantCompletion.fallbackText
            : undefined;
        const authoritativeFinalText = historicalFinal?.finalText ?? liveFinalText;
        const shouldFinalize =
          matchesMessageTurn &&
          !shouldSkipDuplicateSnapshotCompletion &&
          (!isHistorical || historicalFinal !== undefined);

        if (shouldFinalize) {
          const completed = yield* finalizeAssistantMessage({
            event,
            threadId: thread.id,
            messageId: assistantMessageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
            commandTag: "assistant-complete",
            finalDeltaCommandTag: "assistant-delta-finalize",
            hasProjectedMessage: existingAssistantMessage !== undefined,
            ...(existingAssistantMessage !== undefined
              ? {
                  projectedText: existingAssistantMessage.text,
                  projectedStreaming: existingAssistantMessage.streaming,
                }
              : {}),
            ...(assistantCompletion.fallbackText !== undefined
              ? { fallbackText: assistantCompletion.fallbackText }
              : {}),
            ...(authoritativeFinalText === undefined ? {} : { authoritativeFinalText }),
          });

          const childId = event.providerRefs?.childProviderThreadId;
          if (completed && turnId && event.provider === "codex" && childId) {
            // Store a reference to the exact finalized reply under its existing
            // parent turn. The transcript remains in the message projection.
            const reference = createHash("sha256")
              .update(JSON.stringify([thread.id, childId, assistantMessageId]))
              .digest("hex");
            childReply = {
              id: EventId.make("agent-reply:" + reference),
              tone: "info",
              kind: "agent.conversation.reply",
              summary: "Agent reply",
              payload: { childId, messageId: assistantMessageId },
              turnId,
              createdAt: event.createdAt,
            };
          }
          if (turnId && completed !== undefined) {
            yield* forgetAssistantMessageId(thread.id, turnId, assistantMessageId);
            const state = yield* getAssistantSegmentStateForEvent(thread.id, turnId, event);
            if (Option.isSome(state) && state.value.activeMessageId === assistantMessageId) {
              yield* setAssistantSegmentStateForEvent(thread.id, turnId, event, {
                ...state.value,
                activeMessageId: null,
              });
            }
          }
        }
      }

      if (proposedPlanCompletion) {
        const detailedThread = yield* getLoadedThreadDetail();
        yield* finalizeBufferedProposedPlan({
          event,
          threadId: thread.id,
          threadProposedPlans: detailedThread?.proposedPlans ?? [],
          planId: proposedPlanCompletion.planId,
          ...(proposedPlanCompletion.turnId ? { turnId: proposedPlanCompletion.turnId } : {}),
          fallbackMarkdown: proposedPlanCompletion.planMarkdown,
          updatedAt: now,
        });
      }

      if (event.type === "turn.completed") {
        const detailedThread = yield* getLoadedThreadDetail();
        const messages = detailedThread?.messages ?? [];
        const proposedPlans = detailedThread?.proposedPlans ?? [];
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          const assistantMessageIds = yield* getAssistantMessageIdsForTurn(thread.id, turnId);
          yield* Effect.forEach(
            assistantMessageIds,
            (assistantMessageId) =>
              finalizeAssistantMessage({
                event,
                threadId: thread.id,
                messageId: assistantMessageId,
                turnId,
                createdAt: now,
                commandTag: "assistant-complete-finalize",
                finalDeltaCommandTag: "assistant-delta-finalize-fallback",
                hasProjectedMessage: findMessageById(messages, assistantMessageId) !== undefined,
              }),
            { concurrency: 1 },
          ).pipe(
            Effect.asVoid,
            // Finalization is derived projection work. A failure here must not
            // abort the event: the terminal session write would then only run
            // from the exit finalizer, publishing completion with the failure
            // unlogged. Log it and let the normal completion path proceed.
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning(
                    "provider runtime ingestion failed to finalize assistant messages",
                    {
                      eventId: event.eventId,
                      threadId: thread.id,
                      turnId,
                      cause: Cause.pretty(cause),
                    },
                  ),
            ),
          );
          yield* clearAssistantMessageIdsForTurn(thread.id, turnId);
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);

          yield* finalizeBufferedProposedPlan({
            event,
            threadId: thread.id,
            threadProposedPlans: proposedPlans,
            planId: proposedPlanIdForTurn(thread.id, turnId),
            turnId,
            updatedAt: now,
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("provider runtime ingestion failed to finalize proposed plan", {
                    eventId: event.eventId,
                    threadId: thread.id,
                    turnId,
                    cause: Cause.pretty(cause),
                  }),
            ),
          );
        }
      }

      if (event.type === "turn.aborted" || event.type === "session.exited") {
        yield* clearTurnStateForSession(
          thread.id,
          event.type === "turn.aborted" ? eventTurnId : undefined,
        );
      }

      if (event.type === "runtime.error") {
        const runtimeErrorMessage = event.payload.message;

        const shouldApplyRuntimeError = !STRICT_PROVIDER_LIFECYCLE_GUARD
          ? true
          : activeTurnId === null || eventTurnId === undefined || sameId(activeTurnId, eventTurnId);

        if (shouldApplyRuntimeError) {
          yield* dispatchProjection({
            type: "thread.session.set",
            commandId: providerCommandId(event, "runtime-error-session-set"),
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "error",
              providerName: event.provider,
              ...(event.providerInstanceId !== undefined
                ? { providerInstanceId: event.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              activeTurnId: eventTurnId ?? null,
              lastError: runtimeErrorMessage,
              updatedAt: now,
            },
            createdAt: now,
          });
        }
      }

      if (event.type === "thread.metadata.updated" && event.payload.name) {
        yield* dispatchProjection({
          type: "thread.meta.update",
          commandId: providerCommandId(event, "thread-meta-update"),
          threadId: thread.id,
          title: event.payload.name,
        });
      }

      if (event.type === "turn.diff.updated") {
        const turnId = toTurnId(event.turnId);
        const checkpointContext = turnId
          ? yield* projectionSnapshotQuery
              .getThreadCheckpointContext(thread.id)
              .pipe(Effect.map(Option.getOrUndefined))
          : undefined;
        const workspaceCwd =
          checkpointContext?.worktreePath ?? checkpointContext?.workspaceRoot ?? undefined;
        if (turnId && checkpointContext && workspaceCwd && isGitRepository(workspaceCwd)) {
          // Skip if a checkpoint already exists for this turn. A real
          // (non-placeholder) capture from CheckpointReactor should not
          // be clobbered, and dispatching a duplicate placeholder for the
          // same turnId would produce an unstable checkpointTurnCount.
          if (hasCheckpointForTurn(checkpointContext.checkpoints, turnId)) {
            // Already tracked; no-op.
          } else {
            const assistantMessageId = MessageId.make(
              `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
            );
            yield* dispatchProjection({
              type: "thread.turn.diff.complete",
              commandId: providerCommandId(event, "thread-turn-diff-complete"),
              threadId: thread.id,
              turnId,
              completedAt: now,
              checkpointRef: CheckpointRef.make(`provider-diff:${event.eventId}`),
              status: "missing",
              files: [],
              assistantMessageId,
              checkpointTurnCount: maxCheckpointTurnCount(checkpointContext.checkpoints) + 1,
              createdAt: now,
            });
          }
        }
      }

      const workLogActivities = runtimeEventToActivities(event);
      const activities = childReply ? [...workLogActivities, childReply] : workLogActivities;
      // Work-log appends are derived, best-effort projections of this runtime
      // event, and they are the last work an event performs. Isolating each
      // dispatch keeps one failing append from discarding the remaining ones
      // and from aborting the event before it can be marked processed.
      yield* Effect.forEach(activities, (activity) => {
        const command = {
          type: "thread.activity.append",
          commandId:
            activity === childReply
              ? CommandId.make(childReply.id)
              : providerCommandId(event, "thread-activity-append", activity.id),
          threadId: thread.id,
          activity,
          createdAt: activity.createdAt,
        } as const;
        if (isRequestProjection(command)) return requestActivities.append(command);
        return dispatchProjection(command).pipe(
          // A transient SQLITE_BUSY should not cost the work log an entry: retry
          // briefly before giving up, since the event is marked processed
          // afterwards and replay will not deliver it again.
          Effect.retry({ times: 2 }),
          Effect.catchCause((cause) =>
            // Interruption is the one cause that must still unwind: the fiber
            // owning this ingestion is being torn down, so there is nothing
            // left to release.
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("provider runtime ingestion failed to append activity", {
                  eventId: event.eventId,
                  eventType: event.type,
                  threadId: thread.id,
                  activityId: activity.id,
                  activityKind: activity.kind,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }).pipe(Effect.asVoid);
    });

  /**
   * `turn.completed` deliberately withholds its terminal `thread.session.set`
   * until this same runtime event has finalized buffered assistant text and the
   * activities derived from it, so Auto Nudge cannot observe completion mid-way
   * through ingestion. That ordering must not become a durability hazard: the
   * terminal session write is the only release of the thread's active-turn
   * marker, so a failure anywhere in the finalization work would otherwise leave
   * the thread projected `running` until the next Club Code restart. Dispatch it
   * from an exit handler instead, and keep the write itself non-fatal.
   */
  const processRuntimeEvent = (event: ProviderRuntimeEvent) =>
    Effect.suspend(() => {
      const deferredCompletedTurnSessionSet: DeferredTerminalTurnSessionSet = { current: null };
      const dispatchDeferredCompletedTurnSessionSet = Effect.suspend(() => {
        const command = deferredCompletedTurnSessionSet.current;
        deferredCompletedTurnSessionSet.current = null;
        return command === null
          ? Effect.void
          : dispatchSessionProjection(command).pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning(
                  "provider runtime ingestion failed to write the terminal turn session",
                  {
                    eventId: event.eventId,
                    eventType: event.type,
                    threadId: event.threadId,
                    turnId: event.turnId,
                    cause: Cause.pretty(cause),
                  },
                ),
              ),
              Effect.orDie,
            );
      });
      return processRuntimeEventInto(event, deferredCompletedTurnSessionSet).pipe(
        Effect.onExit((exit) =>
          // Interruption is tearing this ingestion fiber down; writing a
          // durable command from that finalizer would race shutdown.
          Exit.hasInterrupts(exit) ? Effect.void : dispatchDeferredCompletedTurnSessionSet,
        ),
      );
    });

  const processDomainEvent = (event: RuntimeIngestionDomainEvent) =>
    Effect.sync(() => {
      if (event.type === "thread.turn-start-requested") {
        // A new user turn is an explicit release of the prior Stop barrier.
        interruptedGoalThreadIds.delete(event.payload.threadId);
        return;
      }
      if (event.type === "thread.goal-set-requested") {
        // Resuming an existing goal is the other explicit operation that may
        // restart provider-owned goal continuation after a user interrupt.
        if (event.payload.status === "active") {
          interruptedGoalThreadIds.delete(event.payload.threadId);
        }
        return;
      }
      if (event.type !== "thread.goal-synced") {
        return;
      }
      if (event.payload.goal?.status === "active") {
        activeGoalThreadIds.add(event.payload.threadId);
      } else {
        activeGoalThreadIds.delete(event.payload.threadId);
      }
    });

  const processRuntimeEventOnce = (
    event: ProviderRuntimeEvent,
    projectionIsNoop?: Effect.Effect<boolean, ProjectionRepositoryError>,
  ) =>
    Effect.gen(function* () {
      if (isProviderDaemonQuarantineGap(event)) {
        replayGap = true;
        recordProviderRuntimeIngestionGapSuspected();
        const cursor = readProviderDaemonRuntimeEventCursor(event);
        if (cursor !== undefined) yield* observeProviderDaemonCursor(cursor);
        return;
      }
      const deliveryCursor = readProviderDaemonRuntimeEventCursor(event);
      if (deliveryCursor !== undefined) yield* releaseOldBuffers(deliveryCursor);
      const eventKey = providerRuntimeEventKey(event);
      const publishTurnIngestionQuiesced = () => {
        const turnId = toTurnId(event.turnId);
        if (event.type !== "turn.completed" || !turnId) {
          return Effect.void;
        }

        // This is the synchronization boundary for independent provider-event
        // consumers. By publishing only after processRuntimeEvent, replay
        // dedupe, and daemon cursor persistence have completed, checkpoint
        // terminalization can wait for text/proposed-plan buffers to flush
        // without relying on arbitrary quiet-time delays.
        return receiptBus.publish({
          type: "provider.turn.ingestion-quiesced",
          threadId: event.threadId,
          turnId,
          provider: event.provider,
          ...(event.providerInstanceId ? { providerInstanceId: event.providerInstanceId } : {}),
          sourceEventId: event.eventId,
          createdAt: event.createdAt,
        });
      };
      const alreadyProcessed = yield* Cache.getOption(processedRuntimeEventIds, eventKey);
      if (Option.isSome(alreadyProcessed)) {
        const replayedProviderDaemonCursor = readProviderDaemonRuntimeEventCursor(event);
        if (replayedProviderDaemonCursor !== undefined) {
          // A reconnect can replay an event that this process already applied.
          // It is still valid cursor progress: advancing it prevents the overlap
          // window from looking like backend ingestion lag indefinitely.
          yield* observeProviderDaemonCursor(replayedProviderDaemonCursor);
        }
        yield* Effect.logDebug("skipping replayed provider runtime event").pipe(
          Effect.annotateLogs({
            eventId: event.eventId,
            eventType: event.type,
            threadId: event.threadId,
          }),
        );
        yield* publishTurnIngestionQuiesced();
        return;
      }

      if (event.type === "thread.usage-accounting.updated") {
        yield* admitUsageAccounting(event);
      } else if (projectionIsNoop === undefined || !(yield* projectionIsNoop)) {
        yield* processRuntimeEvent(event);
      }
      // Deterministic command IDs protect durable projections. This process-local
      // mark also protects buffered assistant/proposed-plan state that can be
      // mutated before an orchestration command is dispatched.
      yield* Cache.set(processedRuntimeEventIds, eventKey, true);
      const providerDaemonCursor = readProviderDaemonRuntimeEventCursor(event);
      if (providerDaemonCursor !== undefined) {
        // Record only after the canonical event has been fully processed. The
        // diagnostics cursor therefore never outruns chat/orchestration state,
        // while the durable checkpoint can remain intentionally batched.
        yield* observeProviderDaemonCursor(providerDaemonCursor);
      }
      yield* publishTurnIngestionQuiesced();
    });

  const processInputSafely = (
    input: RuntimeIngestionInput,
    projectionIsNoop?: Effect.Effect<boolean, ProjectionRepositoryError>,
  ) => {
    if (input.source === "codex-interruption-recovery") {
      return codexRecovery.settle(input.request, flushCodexInterruption).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Codex interruption recovery could not settle pending ingestion"),
        ),
        Effect.ensuring(Deferred.succeed(input.done, undefined)),
      );
    }
    return input.source === "checkpoint"
      ? persistProviderDaemonCursor({ force: true }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              checkpointScheduled = false;
            }),
          ),
        )
      : input.source === "accounting-retry"
        ? retryUsageAccounting
        : (input.source === "runtime"
            ? processRuntimeEventOnce(input.event, projectionIsNoop)
            : processDomainEvent(input.event)
          ).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause);
              }
              if (input.source === "runtime") {
                const cursor = readProviderDaemonRuntimeEventCursor(input.event);
                if (cursor !== undefined) {
                  const event = input.event;
                  return Effect.gen(function* () {
                    recordProviderRuntimeIngestionGapSuspected();
                    yield* Effect.logWarning("provider projection isolated for recovery", {
                      cursor,
                      eventType: event.type,
                    });
                    yield* preserveFailedProjection(sql, cursor, event);
                    replayGap = true;
                    // An earlier read or flush can fail before we reach the normal activity append.
                    // Retry only the idempotent display command, never a provider callback.
                    if (
                      event.type === "request.opened" ||
                      event.type === "request.resolved" ||
                      event.type === "user-input.requested" ||
                      event.type === "user-input.resolved"
                    ) {
                      for (const activity of runtimeEventToActivities(event)) {
                        const command = {
                          type: "thread.activity.append",
                          commandId: providerCommandId(
                            event,
                            "thread-activity-append",
                            activity.id,
                          ),
                          threadId: event.threadId,
                          activity,
                          createdAt: activity.createdAt,
                        } as const;
                        if (isRequestProjection(command)) yield* requestActivities.append(command);
                      }
                    }
                    yield* Cache.set(
                      processedRuntimeEventIds,
                      providerRuntimeEventKey(event),
                      true,
                    );
                    yield* observeProviderDaemonCursor(cursor);
                  });
                }
              }
              return Effect.logWarning("provider runtime ingestion failed to process event", {
                source: input.source,
                eventId: input.event.eventId,
                eventType: input.event.type,
                cause: Cause.pretty(cause),
              });
            }),
          );
  };

  const makeBatchProcessor = (inputs: ReadonlyArray<RuntimeIngestionInput>) => {
    const stableProjectionSequence = orchestrationEngine.stableProjectionSequence;
    let groupEnd = 0;
    let projectionIsNoop: Effect.Effect<boolean, ProjectionRepositoryError> | undefined;
    return (input: RuntimeIngestionInput, index: number) => {
      if (index >= groupEnd) {
        groupEnd = index + 1;
        projectionIsNoop = undefined;
        const first = nativeCodexCommandOutput(input);
        if (first !== undefined && stableProjectionSequence !== undefined) {
          for (; groupEnd < inputs.length; groupEnd += 1) {
            const candidate = inputs[groupEnd]!;
            const next = nativeCodexCommandOutput(candidate);
            if (
              next === undefined ||
              next.threadId !== first.threadId ||
              next.turnId !== first.turnId ||
              next.itemId !== first.itemId ||
              next.providerInstanceId !== first.providerInstanceId
            ) {
              break;
            }
          }
          if (groupEnd > index + 1) {
            let provenSequence: number | false | undefined;
            // Command output has no chat or work-log projection. It can still
            // repair lifecycle state, so read the normal shell once for this
            // contiguous group and only reuse a healthy exact-turn result.
            // Keep the proof local to already-dequeued records and acquire it
            // when the first non-duplicate record reaches projection. Check
            // for intervening commands, including any writer still in flight.
            // Direct stopped-runtime reconciliation clears the active turn;
            // these deltas cannot restart a session with no active turn.
            projectionIsNoop = Effect.gen(function* () {
              if (provenSequence === false) return false;
              const sequence = yield* stableProjectionSequence;
              if (
                sequence === undefined ||
                (provenSequence !== undefined && provenSequence !== sequence)
              ) {
                provenSequence = false;
                return false;
              }
              if (provenSequence === sequence) return true;
              const thread = yield* resolveThreadShell(first.threadId);
              const session = thread?.session;
              const healthy =
                session?.status === "running" &&
                session.lastError === null &&
                session.providerName === first.provider &&
                session.providerInstanceId === first.providerInstanceId &&
                session.activeTurnId === first.turnId;
              provenSequence =
                healthy && (yield* stableProjectionSequence) === sequence ? sequence : false;
              return provenSequence !== false;
            });
          }
        }
      }
      return processInputSafely(input, projectionIsNoop);
    };
  };

  const worker = yield* makeDrainableWorker(processInputSafely, {
    name: "provider-runtime-ingestion",
    capacity: 96,
    batch: { maxSize: RUNTIME_INGESTION_MAX_BATCH_SIZE, makeProcessor: makeBatchProcessor },
  });

  const start: ProviderRuntimeIngestionShape["start"] = () =>
    Effect.gen(function* () {
      const [coverage] = yield* sql<{
        through: number;
      }>`SELECT COALESCE(MAX(through_cursor),0) AS through FROM provider_assistant_projection_cursors`.pipe(
        Effect.mapError(toPersistenceSqlError("provider.assistantCoverage:hydrate")),
        retryProjectionSql,
        Effect.orDie,
      );
      replayCoverageThrough = coverage?.through ?? 0;
      yield* Effect.forkScoped(requestActivities.monitor);
      const pending = yield* sql<{
        planId: string;
        threadId: ThreadId;
        cursor: number;
      }>`
        SELECT plan_id AS "planId", thread_id AS "threadId", through_cursor AS "cursor"
        FROM provider_pending_plans LIMIT 256`.pipe(
        Effect.mapError(toPersistenceSqlError("provider.pendingPlan:hydrate")),
        retryProjectionSql,
        Effect.orDie,
      );
      for (const plan of pending) {
        stagedPlans.set(plan.planId, { cursor: plan.cursor, threadId: plan.threadId });
      }
      // Rehydrate the bounded process-local continuation index from the
      // message-free command read model. Loading thread detail on every token
      // event would put a SQLite query on the provider streaming hot path.
      yield* Effect.gen(function* () {
        const readModel = yield* projectionSnapshotQuery.getCommandReadModel();
        for (const thread of readModel.threads) {
          if (thread.goal?.status === "active") {
            activeGoalThreadIds.add(thread.id);
            if (thread.session?.status === "interrupted") {
              interruptedGoalThreadIds.add(thread.id);
            }
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider goal continuation index hydration failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      );
      if (providerService.persistentRuntimeJournal) {
        const takeGap = () => {
          const pending = replayGap;
          replayGap = false;
          return pending;
        };
        yield* recovery
          .monitor(() => pendingProviderDaemonCursor, takeGap)
          .pipe(
            Effect.tapError(() =>
              Effect.logWarning("provider replay recovery waiting for storage"),
            ),
            Effect.retry({ schedule: Schedule.spaced("30 seconds") }),
            Effect.forkScoped,
          );
      }
      yield* codexRecovery
        .monitor(
          () => pendingProviderDaemonCursor,
          (request) =>
            Effect.gen(function* () {
              const done = yield* Deferred.make<void>();
              yield* worker.enqueue({ source: "codex-interruption-recovery", request, done });
              yield* Deferred.await(done);
            }),
        )
        .pipe(
          Effect.tapError(() =>
            Effect.logWarning("Codex interruption recovery waiting for storage"),
          ),
          Effect.retry({ schedule: Schedule.spaced("30 seconds") }),
          Effect.forkScoped,
        );
      // An idle tail must be acknowledged too. Serialize with projection so
      // checkpoint writes cannot race each other or an in-flight buffer flush.
      yield* Effect.forever(
        Effect.gen(function* () {
          yield* Effect.sleep(1_000);
          if (
            !checkpointScheduled &&
            admissibleProviderDaemonCursor() > lastPersistedProviderDaemonCursor
          ) {
            checkpointScheduled = true;
            yield* worker.enqueue({ source: "checkpoint" });
          }
        }),
      ).pipe(Effect.forkScoped);
      const canonicalEvents = providerService.subscribeCanonicalEvents
        ? yield* providerService.subscribeCanonicalEvents()
        : providerService.streamEvents;
      yield* Effect.forkScoped(
        Stream.runForEach(canonicalEvents, (event) => worker.enqueue({ source: "runtime", event })),
      );
      yield* Effect.forever(
        Effect.sleep(ACCOUNTING_RETRY_INTERVAL).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (
                scheduledAccountingRetry ||
                (pendingAccounting.length === 0 && pendingAccountingGap === undefined) ||
                Date.now() < nextAccountingRetry
              ) {
                return Effect.void;
              }
              scheduledAccountingRetry = true;
              return worker.enqueue({ source: "accounting-retry" });
            }),
          ),
        ),
      ).pipe(Effect.forkScoped);
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
          if (
            event.type !== "thread.turn-start-requested" &&
            event.type !== "thread.goal-set-requested" &&
            event.type !== "thread.goal-synced"
          ) {
            return Effect.void;
          }
          return worker.enqueue({ source: "domain", event });
        }),
      );
    });

  return {
    start,
    drain: worker.drain,
  } satisfies ProviderRuntimeIngestionShape;
});

export const ProviderRuntimeIngestionLive = Layer.effect(
  ProviderRuntimeIngestionService,
  make,
).pipe(
  Layer.provide(ProjectionTurnRepositoryLive),
  Layer.provide(ProjectionThreadMessageRepositoryLive),
  Layer.provide(ProjectionStateRepositoryLive),
  Layer.provide(UsageStatsRepositoryLive),
);
