/**
 * ClaudeAdapterLive - Scoped live implementation for the Claude Agent provider adapter.
 *
 * Wraps `@anthropic-ai/claude-agent-sdk` query sessions behind the generic
 * provider adapter contract and emits canonical runtime events.
 *
 * @module ClaudeAdapterLive
 */
import {
  type CanUseTool,
  type FastModeDisabledReason,
  type FastModeState,
  query,
  type SDKAssistantMessageError,
  type SDKControlInterruptResponse,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type SDKMessage,
  type SDKResultMessage,
  type SettingSource,
  type SpawnOptions as ClaudeSpawnOptions,
  type SpawnedProcess as ClaudeSpawnedProcess,
  type SDKUserMessage,
  type ModelUsage,
} from "@anthropic-ai/claude-agent-sdk";
import { parseCliArgs } from "@cafecode/shared/cliArgs";
import {
  ApprovalRequestId,
  DEFAULT_MODEL_BY_PROVIDER,
  type CanonicalItemType,
  type CanonicalRequestType,
  type ClaudeSettings,
  EventId,
  type ModelSelection,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderInteractionMode,
  ProviderInstanceId,
  ProviderItemId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeTurnStatus,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderSessionStartInput,
  type ThreadTokenUsageSnapshot,
  type ProviderSteerTurnInput,
  type ProviderUserInputAnswers,
  type RuntimeSessionState,
  type RuntimeMode,
  type RuntimeContentStreamKind,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ThreadId,
  TurnId,
  type UserInputQuestion,
} from "@cafecode/contracts";
import {
  applyClaudePromptEffortPrefix,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
  resolvePromptInjectedEffort,
} from "@cafecode/shared/model";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { readSystemPromptFileForInjection } from "../../systemPromptFile.ts";
import { composeNativeCustomInstructions } from "../NativeCustomInstructions.ts";
import { getAgentBrowserBridge } from "../AgentBrowserBridge.ts";
import { makeClaudeEnvironment } from "../Drivers/ClaudeHome.ts";
import { observeClaudeResponseGeneration } from "../claudeResponseGeneration.ts";
import { makeClaudeStdoutBackpressure } from "../claudeStdoutBackpressure.ts";
import {
  configureClaudeUsageVersion,
  makeClaudeUsageAccounting,
  observeClaudeAssistantUsage,
  observeClaudeResultUsage,
  type ClaudeUsageAccounting,
  type ClaudeUsageBaseline,
} from "../claudeUsageAccounting.ts";
import { readClaudeUsageBaseline } from "../claudeUsageBaseline.ts";
import {
  PROVIDER_ADAPTER_EVENT_QUEUE_CAPACITY,
  ProviderJournalBackpressure,
} from "../providerRuntimeOutputSampling.ts";
import { ResponseGenerationClock } from "../responseGenerationClock.ts";
import { spawnProviderProcessAtLowerPriority } from "../ProviderProcessPriority.ts";
import { applyStderrWarningBudget, makeStderrWarningBudgetState } from "../stderrWarningBudget.ts";
import {
  getClaudeModelCapabilities,
  normalizeClaudeCliEffort,
  resolveClaudeApiModelId,
  resolveClaudeSelectedContextWindowTokens,
  resolveClaudeSessionEffort,
} from "./ClaudeProvider.ts";
import {
  ProviderAdapterPermissionModeChangePendingError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import { type ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
const encodeUnknownJsonStringExit = Schema.encodeUnknownExit(Schema.UnknownFromJsonString);
const decodeUnknownJsonStringExit = Schema.decodeUnknownExit(Schema.UnknownFromJsonString);

const PROVIDER = ProviderDriverKind.make("claudeAgent");
const isClaudePermissionMode = Schema.is(
  Schema.Literals(["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"]),
);
export const CLAUDE_ULTRA_CACHING_APPEND_PROMPT = [
  "Keep context growth economical without sacrificing correctness.",
  "Do not repeat completed reasoning, large logs, or source already available by file and symbol.",
  "When producing a handoff or progress summary, use: Objective; Durable requirements and decisions; Completed and validated; Active work; Risks or blockers; Exact next steps.",
  "Preserve unresolved user requirements, safety constraints, failures, and validation evidence.",
].join("\n");

function runtimeModeToClaudePermissionMode(runtimeMode: RuntimeMode): PermissionMode | undefined {
  switch (runtimeMode) {
    case "approval-required":
      // Claude Code 2.1.283-2.1.302 churned the no-mode default between
      // manual and classifier-backed auto depending on provider, telemetry,
      // and install freshness. Approval-required is an explicit Cafe access
      // policy, so request `default` (manual/ask) instead of relying on the
      // CLI's ambient default-mode selection.
      return "default";
    case "auto-accept-edits":
      return "acceptEdits";
    case "full-access":
      return "bypassPermissions";
  }
}

function resolveClaudePermissionMode(input: {
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly basePermissionMode: PermissionMode | undefined;
}): PermissionMode | undefined {
  // Claude Code 2.1.216 calls the standard UI state "manual", while the Agent
  // SDK control protocol continues to spell it `default`. Plan and Auto are
  // real SDK modes, not prompt decorations or aliases for Cafe access policy.
  if (input.interactionMode === "plan" || input.interactionMode === "auto") {
    return input.interactionMode;
  }
  return input.basePermissionMode;
}

type ClaudeTextStreamKind = Extract<RuntimeContentStreamKind, "assistant_text" | "reasoning_text">;
type ClaudeToolResultStreamKind = Extract<
  RuntimeContentStreamKind,
  "command_output" | "file_change_output"
>;
type ClaudeSdkEffort = NonNullable<ClaudeQueryOptions["effort"]>;
type ClaudeSdkThinkingDisplay = "summarized" | "omitted" | null;
type ClaudeCommandLifecycleState = "queued" | "started" | "completed" | "cancelled" | "discarded";
type ClaudePromptLifecycleState = "submitted" | ClaudeCommandLifecycleState;
type ClaudePromptInput = Pick<ProviderSendTurnInput, "input" | "attachments"> &
  Partial<Pick<ProviderSendTurnInput, "modelSelection">>;
// The bundled Claude Code binary can emit newer system subtypes before the
// installed SDK declarations include them. Keep those known runtime shapes in
// a narrow local union so handlers stay typed without dropping diagnostics.
type ClaudeForwardCompatibleSystemMessage =
  | (Record<string, unknown> & {
      readonly type: "system";
      readonly subtype: "commands_changed";
    })
  | (Record<string, unknown> & {
      readonly type: "system";
      readonly subtype: "background_tasks_changed";
      readonly tasks?: ReadonlyArray<unknown>;
    })
  | (Record<string, unknown> & {
      readonly type: "system";
      readonly subtype: "informational";
      readonly content: string;
      readonly level?: string;
      readonly prevent_continuation?: boolean;
      readonly tool_use_id?: string;
    })
  | (Record<string, unknown> & {
      readonly type: "system";
      readonly subtype: "model_refusal_fallback";
      readonly content: string;
      readonly trigger?: string;
      readonly direction?: string;
      // Agent SDK 0.3.222 distinguishes a persistent main-session fallback
      // from a fallback local to a subagent, /btw question, or background fork.
      // Older runtimes omit this field, which upstream defines as session scope.
      readonly scope?: "session" | "local";
      readonly original_model?: string;
      readonly fallback_model?: string;
      readonly request_id?: string;
      readonly api_refusal_category?: string;
      readonly api_refusal_explanation?: string;
      readonly retracted_message_uuids?: ReadonlyArray<string>;
      readonly refused_user_message_uuid?: string;
    })
  | (Record<string, unknown> & {
      readonly type: "system";
      readonly subtype: "model_refusal_no_fallback";
      readonly content: string;
      readonly original_model?: string;
      readonly request_id?: string;
      readonly api_refusal_category?: string;
      readonly api_refusal_explanation?: string;
      readonly refused_user_message_uuid?: string;
    })
  | (Record<string, unknown> & {
      readonly type: "system";
      readonly subtype: "worker_shutting_down";
      readonly reason?: string;
    });
type ClaudeSdkMessageWithForwardCompatibleSystem =
  | SDKMessage
  | ClaudeForwardCompatibleSystemMessage;

// Claude Code 2.1.206 advertises `msg_lifecycle_v1` and emits this top-level
// frame, but Agent SDK 0.3.209 still omits it from the public SDKMessage union.
// Keep the runtime decoder local and narrow until Anthropic publishes the type.
interface ClaudeCommandLifecycleMessage extends Record<string, unknown> {
  readonly type: "command_lifecycle";
  readonly command_uuid: string;
  readonly state: ClaudeCommandLifecycleState;
  readonly uuid?: string;
  readonly session_id?: string;
}

function encodeJsonStringForDiagnostics(input: unknown): string | undefined {
  const result = encodeUnknownJsonStringExit(input);
  return Exit.isSuccess(result) ? result.value : undefined;
}

type PromptQueueItem =
  | {
      readonly type: "message";
      readonly message: SDKUserMessage;
    }
  | {
      readonly type: "terminate";
    };

interface ClaudeResumeState {
  readonly threadId?: ThreadId;
  readonly resume?: string;
  readonly resumeSessionAt?: string;
  readonly turnCount?: number;
}

interface ClaudeTurnState {
  readonly turnId: TurnId;
  readonly startedAt: string;
  /**
   * User turns may only be extended through `steerTurn`; a second `sendTurn`
   * must never silently terminalize them. Synthetic turns are the exception:
   * they represent provider-initiated background output that arrived between
   * user prompts and may be closed before the next explicit user turn starts.
   */
  readonly origin: "user" | "synthetic";
  readonly items: Array<unknown>;
  readonly assistantTextBlocks: Map<number, AssistantTextBlockState>;
  readonly assistantTextBlockOrder: Array<AssistantTextBlockState>;
  readonly capturedProposedPlanKeys: Set<string>;
  readonly reportedSubagentRetryKeys: Set<string>;
  sdkMessageCount: number;
  firstSdkMessageAt?: string;
  firstSdkMessageType?: string;
  firstSdkMessageMethod?: string;
  firstSdkMessageTtftMs?: number;
  lastSdkMessageAt?: string;
  lastSdkMessageType?: string;
  lastSdkMessageMethod?: string;
  promptQueuedAt?: string;
  promptTextBytes?: number;
  promptAttachmentCount?: number;
  watchdogWarningsEmitted: number;
  nextSyntheticAssistantBlockIndex: number;
  /**
   * The exact SDK user message submitted by `sendTurn`. Retained only so a
   * proven-undelivered prompt can be retried byte-for-byte once after an
   * automatic compaction; it is never logged or copied into diagnostics.
   */
  originalPromptMessage?: SDKUserMessage;
  /**
   * Claude Code emitted its synthetic, zero-usage "Prompt is too long"
   * assistant refusal for the current segment. This is one of the proofs that
   * the refused prompt never reached the Messages API.
   */
  promptTooLongRefusalObserved: boolean;
  /**
   * A real (non-refusal) assistant message arrived during this turn. Model
   * output or tool use means the prompt was delivered, so a later refusal can
   * never be retried automatically. (`items` is not usable here because Claude
   * may echo the submitted user message back into it.)
   */
  assistantOutputObserved: boolean;
  /** One-shot context-window recovery; defined once recovery was attempted. */
  contextRecovery?: ClaudeContextRecoveryState;
}

/**
 * State of the single automatic compact-and-retry attempt for a user turn that
 * Claude Code refused locally because the conversation exceeded the selected
 * context window.
 *
 * Flow: refusal result -> queue host `/compact` (stage `compacting`) -> compact
 * result succeeds -> re-queue the original prompt once (stage `retrying`) ->
 * the retry's result settles the canonical turn normally. A second refusal,
 * a failed compaction, or an explicit Stop ends recovery; it never loops.
 * The whole object lives on the turn state, so completing the turn, stopping
 * the session, or closing it discards recovery with no separate cleanup.
 */
interface ClaudeContextRecoveryState {
  readonly compactUuid: string;
  stage: "compacting" | "retrying";
  /** Set by an explicit interrupt; no retry may be queued afterwards. */
  cancelled: boolean;
  /** Outcome reported by `system/status.compact_result` or `compact_boundary`. */
  compactOutcome?: "success" | "failed";
  /**
   * Recovery advanced on the compact command's terminal lifecycle frame before
   * its result arrived. The late compact result must then be absorbed rather
   * than mistaken for the retry's result.
   */
  awaitingLateCompactResult: boolean;
  retryUuid?: string;
}

interface ClaudeDeferredTurnResult {
  readonly status: ProviderRuntimeTurnStatus;
  /** Absent only when context recovery failed from a lifecycle frame. */
  readonly result?: SDKResultMessage;
  readonly errorMessage?: string;
}

interface AssistantTextBlockState {
  readonly itemId: string;
  readonly blockIndex: number;
  emittedTextDelta: boolean;
  fallbackText: string;
  streamClosed: boolean;
  completionEmitted: boolean;
}

interface PendingApproval {
  readonly requestType: CanonicalRequestType;
  readonly detail?: string;
  readonly sessionPermissionUpdates?: PermissionUpdate[];
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
}

interface PendingUserInput {
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
}

interface ToolInFlight {
  readonly itemId: string;
  readonly itemType: CanonicalItemType;
  readonly toolName: string;
  readonly title: string;
  readonly detail?: string;
  readonly input: Record<string, unknown>;
  readonly partialInputJson: string;
  readonly lastEmittedInputFingerprint?: string;
  /**
   * The delegating `Agent`/`Task` tool_use id when this call came from a
   * sub-agent rather than the orchestrator. Agent SDK 0.3.216 forwards a
   * sub-agent's `tool_use`/`tool_result` blocks into the parent stream by
   * default with `parent_tool_use_id` set, so delegated work already reaches
   * this adapter; carrying the id lets consumers attribute it instead of
   * seeing it as the orchestrator's own activity.
   */
  readonly parentToolUseId?: string;
}

type RuntimeFork = <A, E>(effect: Effect.Effect<A, E, never>) => Fiber.Fiber<A, E>;

interface ClaudePendingInterrupt {
  readonly turnState: ClaudeTurnState | undefined;
  readonly deadline: number;
  readonly result: Deferred.Deferred<void, ProviderAdapterError>;
}

interface ClaudeSessionContext {
  session: ProviderSession;
  readonly startupInput: ProviderSessionStartInput;
  readonly promptQueue: Queue.Queue<PromptQueueItem>;
  readonly query: ClaudeQueryRuntime;
  readonly nativeOutputHandoff: ReturnType<typeof makeClaudeStdoutBackpressure> | undefined;
  readonly disposeNativeOutput: () => void;
  readonly runFork: RuntimeFork;
  streamFiber: Fiber.Fiber<void, Error> | undefined;
  /** Retain the exact query until close and reader retirement both succeed. */
  queryClosureUncertain: boolean;
  readonly startedAt: string;
  readonly basePermissionMode: PermissionMode | undefined;
  currentPermissionMode: PermissionMode;
  nativePermissionModeRevision: number;
  permissionModeChanging: boolean;
  currentApiModelId: string | undefined;
  selectedContextWindowTokens: number | undefined;
  resumeSessionId: string | undefined;
  resumeCursorDurable: boolean;
  resumeBaseTurnCount: number;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly turns: Array<{
    id: TurnId;
    items: Array<unknown>;
  }>;
  readonly inFlightTools: Map<string, ToolInFlight>;
  readonly backgroundTaskIds: Set<string>;
  readonly promptLifecycleByUuid: Map<string, ClaudePromptLifecycleState>;
  readonly capabilities: Set<string>;
  readonly fastModeRequested: boolean;
  turnState: ClaudeTurnState | undefined;
  pendingInterrupt?: ClaudePendingInterrupt;
  unconfirmedInterruptInputs?: Set<string>;
  deferredTurnResult: ClaudeDeferredTurnResult | undefined;
  /**
   * A context-recovery `/compact` whose turn was already settled from its
   * lifecycle frame. Its late result (if Claude emits one) is absorbed instead
   * of being treated as a result for a turn that no longer exists.
   */
  lateRecoveryCompactUuid: string | undefined;
  lastFastModeNoticeKey: string | undefined;
  lastKnownContextWindow: number | undefined;
  lastKnownTokenUsage: ThreadTokenUsageSnapshot | undefined;
  readonly responseGenerationClock: ResponseGenerationClock;
  usageAccounting: ClaudeUsageAccounting;
  readonly usageAccountingResetIds: Set<string>;
  usageAccountingConversationId: string | undefined;
  usageAccountingResetOverflow: boolean;
  lastAssistantUuid: string | undefined;
  lastThreadStartedId: string | undefined;
  hasSubmittedUserPrompt: boolean;
  terminalAccessError: ClaudeTerminalAccessError | undefined;
  stopped: boolean;
}

interface ClaudeQueryRuntime extends AsyncIterable<SDKMessage> {
  readonly interrupt: () => Promise<SDKControlInterruptResponse | undefined>;
  // The 0.3.239 runtime implements this control request, but its public Query
  // interface has not exposed the method yet. Keep it optional for older SDKs.
  readonly cancelAsyncMessage?: (messageUuid: string) => Promise<boolean>;
  readonly setModel: (model?: string) => Promise<void>;
  readonly setPermissionMode: (
    mode: PermissionMode,
  ) => Promise<{ readonly mode?: PermissionMode } | void>;
  readonly setMaxThinkingTokens: (
    maxThinkingTokens: number | null,
    thinkingDisplay?: ClaudeSdkThinkingDisplay,
  ) => Promise<void>;
  readonly close: () => void;
}

export interface ClaudeAdapterLiveOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
  readonly createQuery?: (input: {
    readonly prompt: AsyncIterable<SDKUserMessage>;
    readonly options: ClaudeQueryOptions;
  }) => ClaudeQueryRuntime;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  /**
   * Invoked when the adapter observes upstream Claude authentication state
   * change: `true` when a turn fails with a 401/authentication error and
   * `false` when a turn completes successfully again. Lets the owning driver
   * flip the provider snapshot to needs-login without waiting for a probe —
   * the local capability probe cannot detect expired credentials because it
   * never performs an authenticated API request.
   */
  readonly onAuthStatusChanged?: (failed: boolean) => Effect.Effect<void>;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function matchesClaudeAccountingConversation(
  context: ClaudeSessionContext,
  sessionId: unknown,
): boolean {
  // A late frame from a previous conversation cannot settle the new epoch.
  // Claude uses the new conversation ID as session_id after a reset.
  const expected = context.usageAccountingConversationId;
  return (
    expected === undefined ||
    (typeof sessionId === "string" && isUuid(sessionId) && sessionId.toLowerCase() === expected)
  );
}

function isSyntheticClaudeThreadId(value: string): boolean {
  return value.startsWith("claude-thread-");
}

function isZeroTurnClaudeExecutionFailure(message: SDKMessage): boolean {
  return (
    message.type === "result" &&
    message.subtype !== "success" &&
    message.is_error === true &&
    message.num_turns === 0
  );
}

/**
 * User-facing failure for a conversation that no longer fits Claude's selected
 * context window even after one automatic compaction attempt. The text is
 * fixed product prose: it never quotes the provider's refusal or the prompt.
 */
const CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE =
  "This conversation no longer fits in Claude's selected context window and automatic compaction failed. Select the 1M context window or start a new thread.";

const CLAUDE_PROMPT_TOO_LONG_TEXT = /^\s*prompt is too long/i;

/**
 * True when every reported token counter in a Claude usage record is zero.
 *
 * Claude Code writes its locally generated "Prompt is too long" refusal with
 * all-zero usage because no Messages API request was made. A missing usage
 * record is deliberately *not* zero: absence proves nothing about delivery.
 */
function isZeroClaudeUsage(usage: unknown): boolean {
  const record = recordValue(usage);
  if (record === undefined || record.input_tokens !== 0 || record.output_tokens !== 0) {
    return false;
  }
  return [record.cache_creation_input_tokens, record.cache_read_input_tokens].every(
    (value) => value === undefined || value === null || value === 0,
  );
}

function claudeContentStartsWithPromptTooLong(content: unknown): boolean {
  if (typeof content === "string") {
    return CLAUDE_PROMPT_TOO_LONG_TEXT.test(content);
  }
  return (
    Array.isArray(content) &&
    content.some((block) => {
      const text = recordValue(block)?.text;
      return typeof text === "string" && CLAUDE_PROMPT_TOO_LONG_TEXT.test(text);
    })
  );
}

/**
 * Detect Claude Code's synthetic "Prompt is too long" assistant refusal.
 *
 * When a resumed conversation plus the instructions Claude Code re-attaches on
 * each turn exceeds the selected context window, the CLI refuses locally
 * without calling the API and writes an assistant record with
 * `error: "invalid_request"`, model `<synthetic>`, all-zero usage, and the bare
 * text "Prompt is too long". `isApiErrorMessage` is a transcript-only field,
 * so the stream form is identified by the error tag plus any synthetic marker.
 */
function isClaudePromptTooLongRefusalAssistantMessage(message: SDKMessage): boolean {
  if (message.type !== "assistant") {
    return false;
  }
  const record = message as Record<string, unknown>;
  if (record.error !== "invalid_request") {
    return false;
  }
  const inner = recordValue(record.message);
  const syntheticMarker =
    inner?.model === "<synthetic>" ||
    record.isApiErrorMessage === true ||
    isZeroClaudeUsage(inner?.usage);
  return syntheticMarker && claudeContentStartsWithPromptTooLong(inner?.content);
}

/**
 * Detect a result that ended because the prompt exceeded the context window.
 * Prefer the typed `terminal_reason`; older or error-shaped results only carry
 * the refusal text as their primary error / result string.
 */
function isClaudePromptTooLongResult(result: SDKResultMessage): boolean {
  if ((result as Record<string, unknown>).terminal_reason === "prompt_too_long") {
    return true;
  }
  return (
    result.is_error === true && CLAUDE_PROMPT_TOO_LONG_TEXT.test(resultPrimaryError(result) ?? "")
  );
}

function isClaudeAuthFailureSystemMessage(message: SDKMessage): boolean {
  if (message.type !== "system") {
    return false;
  }
  const record = message as Record<string, unknown>;
  return (
    record.subtype === "api_retry" &&
    record.error_status === 401 &&
    record.error === "authentication_failed"
  );
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function trimmedStringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Key for {@link ClaudeSessionContext.inFlightTools}.
 *
 * The Agent SDK forwards a sub-agent's `tool_use`/`tool_result` blocks into the
 * parent stream with their own block indexes, which restart at 0 per nested
 * turn. Keying in-flight tools by the raw block index therefore lets a
 * sub-agent's block 0 overwrite the orchestrator's block 0, so the parent's
 * `content_block_stop` / `tool_result` resolves against the child's entry and
 * the parent call is orphaned or completed with the wrong payload. Scoping the
 * key by `parent_tool_use_id` keeps the two streams in separate namespaces.
 *
 * A length prefix makes this unambiguous even if an upstream tool id itself
 * contains separators. This key remains internal and is never persisted.
 */
function claudeStreamBlockKey(parentToolUseId: string | undefined, blockIndex: number): string {
  return parentToolUseId === undefined
    ? `root:${blockIndex}`
    : `child:${parentToolUseId.length}:${parentToolUseId}:${blockIndex}`;
}

function isClaudeCommandLifecycleState(value: unknown): value is ClaudeCommandLifecycleState {
  return (
    value === "queued" ||
    value === "started" ||
    value === "completed" ||
    value === "cancelled" ||
    value === "discarded"
  );
}

function readClaudeCommandLifecycleMessage(
  value: unknown,
): ClaudeCommandLifecycleMessage | undefined {
  const record = recordValue(value);
  if (
    record?.type !== "command_lifecycle" ||
    trimmedStringValue(record.command_uuid) === undefined ||
    !isClaudeCommandLifecycleState(record.state)
  ) {
    return undefined;
  }

  return record as ClaudeCommandLifecycleMessage;
}

function isTerminalClaudeCommandLifecycleState(state: ClaudeCommandLifecycleState): boolean {
  return state === "completed" || state === "cancelled" || state === "discarded";
}

function claudeResultUserMessageUuid(result: SDKResultMessage): string | undefined {
  return trimmedStringValue((result as Record<string, unknown>).user_message_uuid);
}

/**
 * Retire the Cafe-owned input represented by a Claude result.
 *
 * Agent SDK 0.3.216 correlates successful results with `user_message_uuid`.
 * Older CLIs and error results can omit that field, so the compatibility path
 * retires the oldest input Claude has acknowledged as started. A final fallback
 * handles pre-2.1.206 runtimes that do not emit command lifecycle frames at all.
 * Map insertion order is the provider input order and is never reconstructed
 * from prompt text, keeping this boundary content-blind and deterministic.
 */
function consumeClaudeResultPrompt(
  context: ClaudeSessionContext,
  result: SDKResultMessage,
): string | undefined {
  const correlatedUuid = claudeResultUserMessageUuid(result);
  if (correlatedUuid !== undefined) {
    context.promptLifecycleByUuid.delete(correlatedUuid);
    return correlatedUuid;
  }

  const started = Array.from(context.promptLifecycleByUuid).find(
    ([, state]) => state === "started",
  );
  const fallback = started ?? context.promptLifecycleByUuid.entries().next().value;
  if (fallback === undefined) {
    return undefined;
  }

  const [messageUuid] = fallback;
  context.promptLifecycleByUuid.delete(messageUuid);
  return messageUuid;
}

function claudeTaskTerminalStatus(value: unknown): "completed" | "failed" | "stopped" | undefined {
  const status = trimmedStringValue(value)?.toLowerCase();
  if (status === "completed" || status === "failed" || status === "stopped") {
    return status;
  }
  if (status === "killed" || status === "cancelled" || status === "canceled") {
    return "stopped";
  }
  return undefined;
}

function runtimeStateFromClaudeSessionState(
  state: "idle" | "running" | "requires_action",
): RuntimeSessionState {
  switch (state) {
    case "idle":
      return "ready";
    case "running":
      return "running";
    case "requires_action":
      return "waiting";
  }
}

function resultPrimaryError(result: SDKResultMessage): string | undefined {
  if ("errors" in result && Array.isArray(result.errors)) {
    const first = result.errors.find((entry): entry is string => typeof entry === "string");
    if (first && first.trim().length > 0) {
      return first;
    }
  }

  const resultText = (result as { readonly result?: unknown }).result;
  return typeof resultText === "string" && resultText.trim().length > 0 ? resultText : undefined;
}

function isClaudeAuthFailureResult(message: SDKMessage): message is SDKResultMessage {
  if (message.type !== "result") {
    return false;
  }
  const record = message as Record<string, unknown>;
  return (
    message.is_error === true &&
    (record.api_error_status === 401 ||
      resultPrimaryError(message)?.toLowerCase().includes("invalid authentication credentials") ===
        true)
  );
}

type ClaudeTerminalAccessError = Extract<
  SDKAssistantMessageError,
  "authentication_failed" | "account_on_hold"
>;

function claudeTerminalAccessErrorFromAssistantMessage(
  message: SDKMessage,
): ClaudeTerminalAccessError | undefined {
  if (message.type !== "assistant") {
    return undefined;
  }
  const record = message as Record<string, unknown>;
  if (record.error === "authentication_failed" || record.error === "account_on_hold") {
    return record.error;
  }

  const content = message.message?.content;
  return Array.isArray(content) &&
    content.some((block) => {
      if (!block || typeof block !== "object") {
        return false;
      }
      const text = (block as { readonly text?: unknown }).text;
      return (
        typeof text === "string" &&
        text.toLowerCase().includes("invalid authentication credentials")
      );
    })
    ? "authentication_failed"
    : undefined;
}

function hasDurableClaudeSessionId(message: SDKMessage): boolean {
  if (
    isZeroTurnClaudeExecutionFailure(message) ||
    isClaudeAuthFailureResult(message) ||
    claudeTerminalAccessErrorFromAssistantMessage(message) !== undefined
  ) {
    // Claude Code may allocate a brand-new session id for pre-turn failures
    // such as an invalid resume cursor, then report `error_during_execution`
    // with `num_turns: 0`. That id does not represent the user's durable
    // conversation and must not replace the previous resume session.
    return false;
  }

  if (message.type !== "system") {
    return true;
  }

  return (
    message.subtype !== "hook_started" &&
    message.subtype !== "hook_progress" &&
    message.subtype !== "hook_response"
  );
}

function safeParseJsonObject(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function transcriptLineHasClaudeMessageUuid(line: string, messageUuid: string): boolean {
  const parsed = safeParseJsonObject(line);
  return parsed?.uuid === messageUuid;
}

function transcriptFileContainsClaudeMessageUuid(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly filePath: string;
  readonly messageUuid: string;
}): Effect.Effect<boolean, never> {
  return input.fileSystem.readFileString(input.filePath).pipe(
    Effect.map((contents) =>
      contents
        .split(/\r?\n/)
        .some((line) => transcriptLineHasClaudeMessageUuid(line, input.messageUuid)),
    ),
    Effect.catch(() => Effect.succeed(false)),
  );
}

function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return fallback;
}

function toProcessError(
  cause: unknown,
  fallback: string,
  threadId: ThreadId,
): ProviderAdapterProcessError {
  return new ProviderAdapterProcessError({
    provider: PROVIDER,
    threadId,
    detail: toMessage(cause, fallback),
    cause,
  });
}

function normalizeClaudeStreamMessages(
  cause: Cause.Cause<{ readonly message: string }>,
): ReadonlyArray<string> {
  const errors = Cause.prettyErrors(cause)
    .map((error) => error.message.trim())
    .filter((message) => message.length > 0);
  if (errors.length > 0) {
    return errors;
  }

  const squashed = toMessage(Cause.squash(cause), "").trim();
  return squashed.length > 0 ? [squashed] : [];
}

function getEffectiveClaudeAgentEffort(effort: string | null | undefined): ClaudeSdkEffort | null {
  const normalized = normalizeClaudeCliEffort(effort);
  return normalized ? (normalized as ClaudeSdkEffort) : null;
}

export function resolveClaudeModelSessionOptions(modelSelection: ModelSelection | undefined): {
  readonly apiModelId: string | undefined;
  readonly selectedContextWindowTokens: number | undefined;
  readonly effectiveEffort: ClaudeSdkEffort | null;
  readonly settings: {
    readonly alwaysThinkingEnabled?: boolean;
    readonly fastMode?: boolean;
  };
} {
  modelSelection ??= {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: DEFAULT_MODEL_BY_PROVIDER[PROVIDER] ?? "claude-sonnet-5-5",
  };
  const caps = getClaudeModelCapabilities(modelSelection?.model);
  const descriptors = getProviderOptionDescriptors({ caps });
  const rawEffort = getModelSelectionStringOptionValue(modelSelection, "effort");
  const effort = resolveClaudeSessionEffort(caps, rawEffort) ?? null;
  const fastModeSupported = descriptors.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
  );
  const thinkingSupported = descriptors.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "thinking",
  );
  const fastMode =
    getModelSelectionBooleanOptionValue(modelSelection, "fastMode") === true && fastModeSupported;
  const thinking = thinkingSupported
    ? getModelSelectionBooleanOptionValue(modelSelection, "thinking")
    : undefined;

  return {
    apiModelId: modelSelection ? resolveClaudeApiModelId(modelSelection) : undefined,
    selectedContextWindowTokens: resolveClaudeSelectedContextWindowTokens(modelSelection),
    effectiveEffort: getEffectiveClaudeAgentEffort(effort),
    settings: {
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      fastMode,
    },
  };
}

function isClaudeInterruptedMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("all fibers interrupted without error") ||
    normalized.includes("request was aborted") ||
    normalized.includes("interrupted by user")
  );
}

function isClaudeInterruptedCause(cause: Cause.Cause<{ readonly message: string }>): boolean {
  return (
    Cause.hasInterruptsOnly(cause) ||
    normalizeClaudeStreamMessages(cause).some(isClaudeInterruptedMessage)
  );
}

function messageFromClaudeStreamCause(
  cause: Cause.Cause<{ readonly message: string }>,
  fallback: string,
): string {
  return normalizeClaudeStreamMessages(cause)[0] ?? fallback;
}

function interruptionMessageFromClaudeCause(
  cause: Cause.Cause<{ readonly message: string }>,
): string {
  const message = messageFromClaudeStreamCause(cause, "Claude runtime interrupted.");
  return isClaudeInterruptedMessage(message) ? "Claude runtime interrupted." : message;
}

function resultErrorsText(result: SDKResultMessage): string {
  const errors = "errors" in result && Array.isArray(result.errors) ? result.errors.join(" ") : "";
  const resultText = resultPrimaryError(result) ?? "";
  return `${errors} ${resultText}`.toLowerCase();
}

function isInterruptedResult(result: SDKResultMessage): boolean {
  const errors = resultErrorsText(result);
  if (errors.includes("interrupt")) {
    return true;
  }

  return (
    result.subtype === "error_during_execution" &&
    result.is_error === false &&
    (errors.includes("request was aborted") ||
      errors.includes("interrupted by user") ||
      errors.includes("aborted"))
  );
}

function asRuntimeItemId(value: string): RuntimeItemId {
  return RuntimeItemId.make(value);
}

function maxClaudeContextWindowFromModelUsage(
  modelUsage: Record<string, ModelUsage> | undefined,
): number | undefined {
  if (!modelUsage) return undefined;

  let maxContextWindow: number | undefined;
  for (const value of Object.values(modelUsage)) {
    const contextWindow = value.contextWindow;
    maxContextWindow = Math.max(maxContextWindow ?? 0, contextWindow);
  }

  return maxContextWindow;
}

function normalizeClaudeTokenUsage(
  value: unknown,
  contextWindow?: number,
  totalsAreCumulative = false,
): ThreadTokenUsageSnapshot | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const usage = value as Record<string, unknown>;
  const cacheWriteInputTokens =
    typeof usage.cache_creation_input_tokens === "number" &&
    Number.isFinite(usage.cache_creation_input_tokens)
      ? usage.cache_creation_input_tokens
      : 0;
  const cachedInputTokens =
    typeof usage.cache_read_input_tokens === "number" &&
    Number.isFinite(usage.cache_read_input_tokens)
      ? usage.cache_read_input_tokens
      : 0;
  const inputTokens =
    (typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens)
      ? usage.input_tokens
      : 0) +
    cacheWriteInputTokens +
    cachedInputTokens;
  const outputTokens =
    typeof usage.output_tokens === "number" && Number.isFinite(usage.output_tokens)
      ? usage.output_tokens
      : 0;
  const derivedTotalProcessedTokens = inputTokens + outputTokens;
  const totalProcessedTokens =
    (typeof usage.total_tokens === "number" && Number.isFinite(usage.total_tokens)
      ? usage.total_tokens
      : undefined) ?? (derivedTotalProcessedTokens > 0 ? derivedTotalProcessedTokens : undefined);
  if (totalProcessedTokens === undefined || totalProcessedTokens <= 0) {
    return undefined;
  }

  const maxTokens =
    typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : undefined;
  const usedTokens =
    maxTokens !== undefined ? Math.min(totalProcessedTokens, maxTokens) : totalProcessedTokens;

  return {
    usedTokens,
    lastUsedTokens: usedTokens,
    ...(totalProcessedTokens > usedTokens ? { totalProcessedTokens } : {}),
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(cachedInputTokens > 0
      ? {
          cachedInputTokens,
          lastCachedInputTokens: cachedInputTokens,
          ...(totalsAreCumulative ? { totalCachedInputTokens: cachedInputTokens } : {}),
        }
      : {}),
    ...(cacheWriteInputTokens > 0
      ? {
          cacheWriteInputTokens,
          lastCacheWriteInputTokens: cacheWriteInputTokens,
          ...(totalsAreCumulative ? { totalCacheWriteInputTokens: cacheWriteInputTokens } : {}),
        }
      : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(typeof usage.tool_uses === "number" && Number.isFinite(usage.tool_uses)
      ? { toolUses: usage.tool_uses }
      : {}),
    ...(typeof usage.duration_ms === "number" && Number.isFinite(usage.duration_ms)
      ? { durationMs: usage.duration_ms }
      : {}),
  };
}

const CLAUDE_MESSAGE_USAGE_COUNTER_FIELDS = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "output_tokens",
] as const;

function hasClaudeMessageUsageCounters(value: unknown): boolean {
  const usage = recordValue(value);
  if (!usage) {
    return false;
  }

  return CLAUDE_MESSAGE_USAGE_COUNTER_FIELDS.some((key) => {
    const counter = usage[key];
    return typeof counter === "number" && Number.isFinite(counter);
  });
}

function normalizeClaudeMessageTokenUsage(
  value: unknown,
  contextWindow?: number,
): ThreadTokenUsageSnapshot | undefined {
  // Claude task/subagent updates can also carry a `usage.total_tokens` shape,
  // but those counters describe the background task, not the main transcript's
  // current context window. Only message/result-style usage with Anthropic's
  // token fields is eligible for live context-window projection.
  return hasClaudeMessageUsageCounters(value)
    ? normalizeClaudeTokenUsage(value, contextWindow)
    : undefined;
}

function claudeStreamEventUsagePayload(message: SDKMessage): unknown {
  if (message.type !== "stream_event") {
    return undefined;
  }

  const event = recordValue(message.event);
  if (!event) {
    return undefined;
  }

  if (event.type === "message_start") {
    return recordValue(event.message)?.usage;
  }
  if (event.type === "message_delta") {
    return event.usage;
  }

  return undefined;
}

function claudeAssistantUsagePayload(message: SDKMessage): unknown {
  if (message.type !== "assistant") {
    return undefined;
  }

  return recordValue(message.message)?.usage;
}

const THREAD_TOKEN_USAGE_SNAPSHOT_KEYS = [
  "usedTokens",
  "totalProcessedTokens",
  "totalOutputTokens",
  "totalCachedInputTokens",
  "maxTokens",
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "totalCacheWriteInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
  "lastUsedTokens",
  "lastInputTokens",
  "lastCachedInputTokens",
  "lastCacheWriteInputTokens",
  "lastOutputTokens",
  "lastReasoningOutputTokens",
  "toolUses",
  "durationMs",
  "compactsAutomatically",
  "autoCompactTokenLimit",
] as const satisfies ReadonlyArray<keyof ThreadTokenUsageSnapshot>;

function sameThreadTokenUsageSnapshot(
  left: ThreadTokenUsageSnapshot | undefined,
  right: ThreadTokenUsageSnapshot,
): boolean {
  if (!left) {
    return false;
  }

  return THREAD_TOKEN_USAGE_SNAPSHOT_KEYS.every((key) => left[key] === right[key]);
}

function asCanonicalTurnId(value: TurnId): TurnId {
  return value;
}

function asRuntimeRequestId(value: ApprovalRequestId): RuntimeRequestId {
  return RuntimeRequestId.make(value);
}

function readClaudeResumeState(resumeCursor: unknown): ClaudeResumeState | undefined {
  if (!resumeCursor || typeof resumeCursor !== "object") {
    return undefined;
  }
  const cursor = resumeCursor as {
    threadId?: unknown;
    resume?: unknown;
    sessionId?: unknown;
    resumeSessionAt?: unknown;
    turnCount?: unknown;
  };

  const threadIdCandidate = typeof cursor.threadId === "string" ? cursor.threadId : undefined;
  const threadId =
    threadIdCandidate && !isSyntheticClaudeThreadId(threadIdCandidate)
      ? ThreadId.make(threadIdCandidate)
      : undefined;
  const resumeCandidate =
    typeof cursor.resume === "string"
      ? cursor.resume
      : typeof cursor.sessionId === "string"
        ? cursor.sessionId
        : undefined;
  const resume = resumeCandidate && isUuid(resumeCandidate) ? resumeCandidate : undefined;
  const resumeSessionAt =
    typeof cursor.resumeSessionAt === "string" ? cursor.resumeSessionAt : undefined;
  const turnCountValue = typeof cursor.turnCount === "number" ? cursor.turnCount : undefined;

  return {
    ...(threadId ? { threadId } : {}),
    ...(resume ? { resume } : {}),
    ...(resumeSessionAt ? { resumeSessionAt } : {}),
    ...(turnCountValue !== undefined && Number.isInteger(turnCountValue) && turnCountValue >= 0
      ? { turnCount: turnCountValue }
      : {}),
  };
}

function isDurableClaudeResumeState(
  resumeState: ClaudeResumeState | undefined,
): resumeState is ClaudeResumeState & { readonly resume: string } {
  if (!resumeState?.resume) {
    return false;
  }
  return Boolean(resumeState.resumeSessionAt) || (resumeState.turnCount ?? 0) > 0;
}

const CLAUDE_PROJECT_DIRECTORY_PREFIX_LIMIT = 200;

function claudeProjectDirectoryHash(value: string): string {
  // Claude Code uses the conventional signed 32-bit JavaScript string hash
  // here. Keep the bitwise truncation explicit so long-path transcript lookup
  // remains byte-for-byte compatible with the upstream CLI on every host.
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

/**
 * Encode an absolute cwd using Claude Code's project-directory algorithm.
 *
 * Agent SDK 0.3.215's `projectKey` implementation replaces every
 * non-alphanumeric character, not only the host path separator, and bounds
 * long names with a deterministic hash suffix. Besides matching upstream,
 * replacing the Windows volume colon prevents an invalid `projects/C:...`
 * child path from escaping the intended directory component.
 */
export function encodeClaudeProjectDirectoryName(resolvedCwd: string): string {
  const encoded = resolvedCwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (encoded.length <= CLAUDE_PROJECT_DIRECTORY_PREFIX_LIMIT) {
    return encoded;
  }
  return `${encoded.slice(0, CLAUDE_PROJECT_DIRECTORY_PREFIX_LIMIT)}-${claudeProjectDirectoryHash(resolvedCwd)}`;
}

export function claudeProjectDirectoryName(path: Pick<Path.Path, "resolve">, cwd: string): string {
  return encodeClaudeProjectDirectoryName(path.resolve(cwd));
}

function resolveClaudeConfigDirectory(path: Path.Path, env: NodeJS.ProcessEnv): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) {
    return path.resolve(configDir);
  }
  const homePath = env.HOME?.trim();
  return homePath ? path.join(path.resolve(homePath), ".claude") : path.resolve(".claude");
}

function pathExists(
  fileSystem: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<boolean, never> {
  return fileSystem.exists(filePath).pipe(Effect.catch(() => Effect.succeed(false)));
}

function copyRegularFileIfMissing(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sourcePath: string;
  readonly targetPath: string;
}): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    if (yield* pathExists(input.fileSystem, input.targetPath)) {
      return false;
    }
    const sourceInfo = yield* input.fileSystem
      .stat(input.sourcePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (sourceInfo?.type !== "File") {
      return false;
    }
    yield* input.fileSystem
      .makeDirectory(input.path.dirname(input.targetPath), { recursive: true })
      .pipe(Effect.catch(() => Effect.void));
    return yield* input.fileSystem
      .copy(input.sourcePath, input.targetPath, {
        overwrite: false,
        preserveTimestamps: true,
      })
      .pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
  });
}

function copyDirectoryIfMissing(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sourcePath: string;
  readonly targetPath: string;
}): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    if (yield* pathExists(input.fileSystem, input.targetPath)) {
      return false;
    }
    const sourceInfo = yield* input.fileSystem
      .stat(input.sourcePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (sourceInfo?.type !== "Directory") {
      return false;
    }
    yield* input.fileSystem
      .makeDirectory(input.path.dirname(input.targetPath), { recursive: true })
      .pipe(Effect.catch(() => Effect.void));
    return yield* input.fileSystem
      .copy(input.sourcePath, input.targetPath, {
        overwrite: false,
        preserveTimestamps: true,
      })
      .pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
  });
}

function isDirectory(
  fileSystem: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<boolean, never> {
  return fileSystem.stat(filePath).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.catch(() => Effect.succeed(false)),
  );
}

const ensureClaudeResumeArtifactsForCwd = Effect.fn(
  "ClaudeAdapter.ensureClaudeResumeArtifactsForCwd",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
  readonly resumeSessionId: string | undefined;
}): Effect.fn.Return<
  | {
      readonly checked: false;
      readonly reason: "missing-cwd-or-session";
    }
  | {
      readonly checked: true;
      readonly sessionFileExists: boolean;
      readonly targetSessionFile: string;
      readonly targetProjectDirectory: string;
      readonly copiedFile: boolean;
      readonly copiedDirectory: boolean;
      readonly sourceProjectDirectory?: string;
    },
  never
> {
  if (!input.cwd || !input.resumeSessionId) {
    return {
      checked: false,
      reason: "missing-cwd-or-session",
    };
  }

  const { fileSystem, path } = input;
  const resumeSessionId = input.resumeSessionId;
  const projectsDirectory = path.join(resolveClaudeConfigDirectory(path, input.env), "projects");
  if (!(yield* pathExists(fileSystem, projectsDirectory))) {
    const targetProjectDirectory = path.join(
      projectsDirectory,
      claudeProjectDirectoryName(path, input.cwd),
    );
    return {
      checked: true,
      sessionFileExists: false,
      targetSessionFile: path.join(targetProjectDirectory, `${resumeSessionId}.jsonl`),
      targetProjectDirectory,
      copiedFile: false,
      copiedDirectory: false,
    };
  }

  const targetProjectDirectory = path.join(
    projectsDirectory,
    claudeProjectDirectoryName(path, input.cwd),
  );
  const targetSessionFile = path.join(targetProjectDirectory, `${resumeSessionId}.jsonl`);
  const targetSessionDirectory = path.join(targetProjectDirectory, resumeSessionId);

  const result = yield* Effect.gen(function* () {
    const targetSessionFileExists = yield* pathExists(fileSystem, targetSessionFile);
    if (targetSessionFileExists) {
      return {
        checked: true as const,
        sessionFileExists: true,
        targetSessionFile,
        targetProjectDirectory,
        copiedFile: false,
        copiedDirectory: false,
      };
    }

    const projectEntries = yield* fileSystem.readDirectory(projectsDirectory);
    for (const entryName of projectEntries) {
      const sourceProjectDirectory = path.join(projectsDirectory, entryName);
      if (sourceProjectDirectory === targetProjectDirectory) {
        continue;
      }
      if (!(yield* isDirectory(fileSystem, sourceProjectDirectory))) {
        continue;
      }

      const sourceSessionFile = path.join(sourceProjectDirectory, `${resumeSessionId}.jsonl`);
      const sourceSessionDirectory = path.join(sourceProjectDirectory, resumeSessionId);
      const sourceSessionFileExists = yield* pathExists(fileSystem, sourceSessionFile);
      const sourceSessionDirectoryExists = yield* pathExists(fileSystem, sourceSessionDirectory);
      if (!sourceSessionFileExists && !sourceSessionDirectoryExists) {
        continue;
      }

      const copiedFile = sourceSessionFileExists
        ? yield* copyRegularFileIfMissing({
            fileSystem,
            path,
            sourcePath: sourceSessionFile,
            targetPath: targetSessionFile,
          })
        : false;
      const copiedDirectory = sourceSessionDirectoryExists
        ? yield* copyDirectoryIfMissing({
            fileSystem,
            path,
            sourcePath: sourceSessionDirectory,
            targetPath: targetSessionDirectory,
          })
        : false;
      if (!copiedFile && !copiedDirectory) {
        return {
          checked: true as const,
          sessionFileExists: yield* pathExists(fileSystem, targetSessionFile),
          targetSessionFile,
          targetProjectDirectory,
          copiedFile,
          copiedDirectory,
          sourceProjectDirectory,
        };
      }

      return {
        checked: true as const,
        sessionFileExists: yield* pathExists(fileSystem, targetSessionFile),
        targetSessionFile,
        targetProjectDirectory,
        copiedFile,
        copiedDirectory,
        sourceProjectDirectory,
      };
    }
    return {
      checked: true as const,
      sessionFileExists: yield* pathExists(fileSystem, targetSessionFile),
      targetSessionFile,
      targetProjectDirectory,
      copiedFile: false,
      copiedDirectory: false,
    };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("claude.resume.artifacts.copy-failed", {
        sessionId: input.resumeSessionId,
        cwd: input.cwd,
        cause: Cause.pretty(cause),
      }).pipe(
        Effect.as({
          checked: true as const,
          sessionFileExists: false,
          targetSessionFile,
          targetProjectDirectory,
          copiedFile: false,
          copiedDirectory: false,
        }),
      ),
    ),
  );

  const copiedSourceProjectDirectory =
    "sourceProjectDirectory" in result ? result.sourceProjectDirectory : undefined;
  if (copiedSourceProjectDirectory !== undefined && (result.copiedFile || result.copiedDirectory)) {
    yield* Effect.logInfo("claude.resume.artifacts.copied-for-cwd", {
      sessionId: input.resumeSessionId,
      sourceProjectDirectory: copiedSourceProjectDirectory,
      targetProjectDirectory: result.targetProjectDirectory,
      copiedFile: result.copiedFile,
      copiedDirectory: result.copiedDirectory,
      sessionFileExists: result.sessionFileExists,
    });
  }

  return result;
});

const findClaudeSessionIdByMessageUuid = Effect.fn(
  "ClaudeAdapter.findClaudeSessionIdByMessageUuid",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly projectDirectory: string;
  readonly messageUuid: string | undefined;
}): Effect.fn.Return<string | undefined, never> {
  if (!input.messageUuid) {
    return undefined;
  }

  const entries = yield* input.fileSystem
    .readDirectory(input.projectDirectory)
    .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)));
  for (const entryName of entries.toSorted()) {
    if (!entryName.endsWith(".jsonl")) {
      continue;
    }

    const sessionId = entryName.slice(0, -".jsonl".length);
    if (!isUuid(sessionId)) {
      continue;
    }

    const filePath = input.path.join(input.projectDirectory, entryName);
    if (
      yield* transcriptFileContainsClaudeMessageUuid({
        fileSystem: input.fileSystem,
        filePath,
        messageUuid: input.messageUuid,
      })
    ) {
      return sessionId;
    }
  }

  return undefined;
});

type ClaudeToolUseSource = "tool_use" | "server_tool_use" | "mcp_tool_use";

// Claude Code's documented built-in delegation tool is `Agent`; `Task` remains
// its supported legacy alias. Do not infer delegation from a custom/MCP name:
// Matrix marks this category VERIFIED, so a false positive would overclaim work
// that the provider never delegated.
const CLAUDE_DELEGATION_TOOL_NAMES = new Set(["agent", "task"]);

function classifyToolItemType(
  toolName: string,
  source: ClaudeToolUseSource = "tool_use",
): CanonicalItemType {
  const normalized = toolName.trim().toLowerCase();
  if (source === "tool_use" && CLAUDE_DELEGATION_TOOL_NAMES.has(normalized)) {
    return "collab_agent_tool_call";
  }
  if (
    normalized.includes("bash") ||
    normalized.includes("command") ||
    normalized.includes("shell") ||
    normalized.includes("terminal")
  ) {
    return "command_execution";
  }
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("file") ||
    normalized.includes("patch") ||
    normalized.includes("replace") ||
    normalized.includes("create") ||
    normalized.includes("delete")
  ) {
    return "file_change";
  }
  if (normalized.includes("mcp")) {
    return "mcp_tool_call";
  }
  if (normalized.includes("websearch") || normalized.includes("web search")) {
    return "web_search";
  }
  if (normalized.includes("image")) {
    return "image_view";
  }
  return "dynamic_tool_call";
}

function isReadOnlyToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return (
    normalized === "read" ||
    normalized.includes("read file") ||
    normalized.includes("view") ||
    normalized.includes("grep") ||
    normalized.includes("glob") ||
    normalized.includes("search")
  );
}

function classifyRequestType(toolName: string): CanonicalRequestType {
  if (isReadOnlyToolName(toolName)) {
    return "file_read_approval";
  }
  const itemType = classifyToolItemType(toolName);
  return itemType === "command_execution"
    ? "command_execution_approval"
    : itemType === "file_change"
      ? "file_change_approval"
      : "dynamic_tool_call";
}

function sessionPermissionUpdatesFor(
  toolName: string,
  callbackOptions: Parameters<CanUseTool>[2],
): PermissionUpdate[] | undefined {
  const { suggestions, suppressAlwaysAllowRule, matchedAskRule } = callbackOptions;
  // SDK 0.3.339+ marks Auto requests where a human approval covers one call.
  const autoModeUnchecked =
    "autoModeUnchecked" in callbackOptions && callbackOptions.autoModeUnchecked === true;
  // SDK 0.3.341 forwards the native policy that disables always-allow rules.
  const managedRulesOnly =
    "managedRulesOnly" in callbackOptions && callbackOptions.managedRulesOnly === true;
  if (
    suppressAlwaysAllowRule ||
    matchedAskRule !== undefined ||
    autoModeUnchecked ||
    managedRulesOnly ||
    !Array.isArray(suggestions) ||
    suggestions.length === 0
  ) {
    return undefined;
  }

  // The SDK can suggest localSettings for Bash. Keep its scoped rule
  // content and apply it only to this session. Mode and directory updates and
  // rules from other destinations are outside this approval action's scope.
  const updates: PermissionUpdate[] = [];
  for (const suggestion of suggestions) {
    if (
      suggestion?.type !== "addRules" ||
      suggestion.behavior !== "allow" ||
      (suggestion.destination !== "session" && suggestion.destination !== "localSettings") ||
      !Array.isArray(suggestion.rules) ||
      suggestion.rules.length === 0
    ) {
      return undefined;
    }

    const rules: typeof suggestion.rules = [];
    for (const rule of suggestion.rules) {
      if (
        rule?.toolName !== toolName ||
        typeof rule.ruleContent !== "string" ||
        /^[\s*?:./\\]*$/.test(rule.ruleContent)
      ) {
        return undefined;
      }
      rules.push({ toolName, ruleContent: rule.ruleContent });
    }
    updates.push({ type: "addRules", behavior: "allow", destination: "session", rules });
  }
  return updates;
}

function isTodoTool(toolName: string): boolean {
  return toolName.toLowerCase().includes("todowrite");
}

type PlanStep = {
  step: string;
  status: "pending" | "inProgress" | "completed";
};

function extractPlanStepsFromTodoInput(input: Record<string, unknown>): PlanStep[] | null {
  // TodoWrite format: { todos: [{ content, status, activeForm? }] }
  const todos = input.todos;
  if (!Array.isArray(todos) || todos.length === 0) {
    return null;
  }
  return todos
    .filter((t): t is Record<string, unknown> => t !== null && typeof t === "object")
    .map((todo) => ({
      step:
        typeof todo.content === "string" && todo.content.trim().length > 0
          ? todo.content.trim()
          : "Task",
      status:
        todo.status === "completed"
          ? "completed"
          : todo.status === "in_progress"
            ? "inProgress"
            : "pending",
    }));
}

function summarizeToolRequest(
  toolName: string,
  input: Record<string, unknown>,
  itemType = classifyToolItemType(toolName),
): string {
  const commandValue = input.command ?? input.cmd;
  const command = typeof commandValue === "string" ? commandValue : undefined;
  if (command && command.trim().length > 0) {
    return `${toolName}: ${command.trim().slice(0, 400)}`;
  }

  // For agent/subagent tools, prefer human-readable description or prompt over raw JSON
  if (itemType === "collab_agent_tool_call") {
    const description =
      typeof input.description === "string" ? input.description.trim() : undefined;
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : undefined;
    const subagentType =
      typeof input.subagent_type === "string" ? input.subagent_type.trim() : undefined;
    const label = description || (prompt ? prompt.slice(0, 200) : undefined);
    if (label) {
      return subagentType ? `${subagentType}: ${label}` : label;
    }
  }

  const serialized = encodeJsonStringForDiagnostics(input) ?? "[unserializable input]";
  if (serialized.length <= 400) {
    return `${toolName}: ${serialized}`;
  }
  return `${toolName}: ${serialized.slice(0, 397)}...`;
}

function titleForTool(itemType: CanonicalItemType): string {
  switch (itemType) {
    case "command_execution":
      return "Command run";
    case "file_change":
      return "File change";
    case "mcp_tool_call":
      return "MCP tool call";
    case "collab_agent_tool_call":
      return "Subagent task";
    case "web_search":
      return "Web search";
    case "image_view":
      return "Image view";
    case "dynamic_tool_call":
      return "Tool call";
    default:
      return "Item";
  }
}

const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const CLAUDE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;
const CLAUDE_TURN_START_WATCHDOG_DELAYS = [
  "2 seconds",
  "10 seconds",
  "30 seconds",
  "60 seconds",
] as const;
const MAX_CLAUDE_STDERR_DIAGNOSTIC_CHARS = 2_000;
const ANSI_ESCAPE_SEQUENCE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-?]*[ -/]*[@-~]`, "g");
const CLAUDE_EXECUTION_DIAGNOSTIC_PREFIX = "[ede_diagnostic]";

function makeClaudeTurnState(input: {
  readonly turnId: TurnId;
  readonly startedAt: string;
  readonly origin: "user" | "synthetic";
}): ClaudeTurnState {
  return {
    turnId: input.turnId,
    startedAt: input.startedAt,
    origin: input.origin,
    items: [],
    assistantTextBlocks: new Map(),
    assistantTextBlockOrder: [],
    capturedProposedPlanKeys: new Set(),
    reportedSubagentRetryKeys: new Set(),
    sdkMessageCount: 0,
    watchdogWarningsEmitted: 0,
    nextSyntheticAssistantBlockIndex: -1,
    promptTooLongRefusalObserved: false,
    assistantOutputObserved: false,
  };
}

/**
 * Prove that a "Prompt is too long" refusal happened before the prompt reached
 * the Messages API, which is the only condition under which Cafe may resend a
 * user prompt automatically (AGENTS.md: never resend after a crash unless it is
 * durably proven the provider never received it).
 *
 * Accepted proofs, each requiring that this turn produced no model output:
 * - Claude Code emitted its synthetic refusal (model `<synthetic>`, all-zero
 *   usage), which the CLI writes 30-odd ms after the user record without any
 *   API request; or
 * - the result itself reports all-zero token usage, so no request was billed
 *   or processed.
 * `terminal_reason: "prompt_too_long"` alone identifies the refusal but is not
 * delivery proof: a turn whose tool results grow past the window mid-turn ends
 * the same way after the model already acted, and replaying it would repeat
 * those actions.
 */
function claudeContextRecoveryDeliveryProof(
  turnState: ClaudeTurnState,
  result: SDKResultMessage,
): "synthetic-refusal" | "zero-usage-result" | undefined {
  if (turnState.assistantOutputObserved) {
    return undefined;
  }
  if (turnState.promptTooLongRefusalObserved) {
    return "synthetic-refusal";
  }
  return isZeroClaudeUsage(result.usage) ? "zero-usage-result" : undefined;
}

/**
 * Identify the result produced by the recovery `/compact` command. Results
 * carry `user_message_uuid` on current runtimes; without it, the result that
 * arrives while compaction is pending is the compact's, because recovery only
 * starts when no other Cafe input is queued ahead of it. After recovery has
 * already advanced on the compact's lifecycle frame, only a result marked as a
 * local slash command can be the late compact result.
 */
function isClaudeContextRecoveryCompactResult(
  result: SDKResultMessage,
  recovery: ClaudeContextRecoveryState,
): boolean {
  const correlatedUuid = claudeResultUserMessageUuid(result);
  if (correlatedUuid !== undefined) {
    return correlatedUuid === recovery.compactUuid;
  }
  if (recovery.awaitingLateCompactResult) {
    return typeof (result as Record<string, unknown>).local_command === "string";
  }
  return recovery.stage === "compacting";
}

/**
 * Build the host-generated `/compact` command used by context recovery.
 *
 * This is deliberately NOT stamped `origin: { kind: "human" }`: Agent SDK
 * 0.3.211+ reserves that attestation for input a person typed, and Cafe
 * generated this command. It also omits `client_composed` (which disables
 * slash-command dispatch per the 0.3.317 SDK types) and `isSynthetic`/
 * `shouldQuery`, so the CLI parses it as an ordinary streamed slash command,
 * matching the SDK's documented `prompt: "/compact"` usage. Assumption that
 * could not be verified from the bundled native CLI: unattributed origin does
 * not block built-in local slash commands. If it did, the command would fail
 * or be discarded and recovery fails closed with the actionable message.
 */
function buildClaudeCompactCommandMessage(messageUuid: string): SDKUserMessage {
  return {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    uuid: messageUuid,
    message: {
      role: "user",
      content: "/compact",
    },
  } as SDKUserMessage;
}

function sanitizeDiagnosticLine(value: string): string {
  let withoutControlCharacters = "";
  for (const char of value.replace(ANSI_ESCAPE_SEQUENCE, "")) {
    const code = char.charCodeAt(0);
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31)) {
      continue;
    }
    if (code === 127) {
      continue;
    }
    withoutControlCharacters += char;
  }
  return withoutControlCharacters.trim().slice(0, MAX_CLAUDE_STDERR_DIAGNOSTIC_CHARS);
}

function isClaudeExecutionDiagnosticLine(line: string): boolean {
  // Claude Code emits these stderr-only execution summaries during healthy
  // tool-use flows. They are SDK telemetry, not actionable provider failures,
  // so Cafe drops them before they can become work-log warnings or toasts.
  const normalized = line.toLowerCase();
  return (
    normalized === CLAUDE_EXECUTION_DIAGNOSTIC_PREFIX ||
    normalized.startsWith(`${CLAUDE_EXECUTION_DIAGNOSTIC_PREFIX} `)
  );
}

function splitClaudeStderrLines(data: string): ReadonlyArray<string> {
  return data
    .split(/\r?\n/)
    .map(sanitizeDiagnosticLine)
    .filter((line) => line.length > 0 && !isClaudeExecutionDiagnosticLine(line));
}

function buildPromptText(input: ClaudePromptInput, boundInstanceId: ProviderInstanceId): string {
  const rawEffort =
    input.modelSelection?.instanceId === boundInstanceId
      ? getModelSelectionStringOptionValue(input.modelSelection, "effort")
      : null;
  const claudeModel =
    input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection.model : undefined;
  const caps = getClaudeModelCapabilities(claudeModel);

  const promptEffort = resolvePromptInjectedEffort(caps, rawEffort);
  return applyClaudePromptEffortPrefix(input.input?.trim() ?? "", promptEffort);
}

function buildUserMessage(input: {
  readonly sdkContent: Array<Record<string, unknown>>;
  readonly messageUuid: string;
}): SDKUserMessage {
  return {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    uuid: input.messageUuid,
    // Agent SDK 0.3.211+ documents that hosts wrapping keyboard input must
    // explicitly attest human provenance. Leaving origin absent is not a
    // neutral legacy value: strict upstream isHuman() gates fail closed and
    // treat the message as unattributed.
    origin: { kind: "human" },
    message: {
      role: "user",
      content: input.sdkContent as unknown as SDKUserMessage["message"]["content"],
    },
  } as SDKUserMessage;
}

function buildClaudeImageContentBlock(input: {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}): Record<string, unknown> {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: input.mimeType,
      data: Buffer.from(input.bytes).toString("base64"),
    },
  };
}

const buildUserMessageEffect = Effect.fn("buildUserMessageEffect")(function* (
  input: ClaudePromptInput,
  dependencies: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly attachmentsDir: string;
    readonly boundInstanceId: ProviderInstanceId;
    readonly method: "turn/start" | "turn/steer";
    readonly messageUuid: string;
  },
) {
  const text = buildPromptText(input, dependencies.boundInstanceId);
  const sdkContent: Array<Record<string, unknown>> = [];

  if (text.length > 0) {
    sdkContent.push({ type: "text", text });
  }

  for (const attachment of input.attachments ?? []) {
    if (attachment.type !== "image") {
      continue;
    }

    if (!SUPPORTED_CLAUDE_IMAGE_MIME_TYPES.has(attachment.mimeType)) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: dependencies.method,
        detail: `Unsupported Claude image attachment type '${attachment.mimeType}'.`,
      });
    }

    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: dependencies.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: dependencies.method,
        detail: `Invalid attachment id '${attachment.id}'.`,
      });
    }

    const bytes = yield* dependencies.fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: dependencies.method,
            detail: toMessage(cause, "Failed to read attachment file."),
            cause,
          }),
      ),
    );

    sdkContent.push(
      buildClaudeImageContentBlock({
        mimeType: attachment.mimeType,
        bytes,
      }),
    );
  }

  return buildUserMessage({ sdkContent, messageUuid: dependencies.messageUuid });
});

function turnStatusFromResult(result: SDKResultMessage): ProviderRuntimeTurnStatus {
  const errors = resultErrorsText(result);
  if (isInterruptedResult(result)) {
    return "interrupted";
  }
  if (result.is_error === true) {
    return "failed";
  }
  if (result.subtype === "success") {
    return "completed";
  }
  if (errors.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

function streamKindFromDeltaType(deltaType: string): ClaudeTextStreamKind {
  return deltaType.includes("thinking") ? "reasoning_text" : "assistant_text";
}

function nativeProviderRefs(
  _context: ClaudeSessionContext,
  options?: {
    readonly providerItemId?: string | undefined;
  },
): NonNullable<ProviderRuntimeEvent["providerRefs"]> {
  if (options?.providerItemId) {
    return {
      providerItemId: ProviderItemId.make(options.providerItemId),
    };
  }
  return {};
}

function isClaudeUnfinishedTaskAtResume(message: SDKMessage): boolean {
  return (
    message.type === "system" &&
    message.subtype === "task_notification" &&
    message.reason === "unfinished_at_resume"
  );
}

function extractAssistantTextBlocks(message: SDKMessage): Array<string> {
  if (message.type !== "assistant") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const fragments: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const candidate = block as { type?: unknown; text?: unknown };
    if (
      candidate.type === "text" &&
      typeof candidate.text === "string" &&
      candidate.text.length > 0
    ) {
      fragments.push(candidate.text);
    }
  }

  return fragments;
}

function extractContentBlockText(block: unknown): string {
  if (!block || typeof block !== "object") {
    return "";
  }

  const candidate = block as { type?: unknown; text?: unknown };
  return candidate.type === "text" && typeof candidate.text === "string" ? candidate.text : "";
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => extractTextContent(entry)).join("");
  }

  if (!value || typeof value !== "object") {
    return "";
  }

  const record = value as {
    text?: unknown;
    content?: unknown;
  };

  if (typeof record.text === "string") {
    return record.text;
  }

  return extractTextContent(record.content);
}

function extractExitPlanModePlan(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as {
    plan?: unknown;
  };
  return typeof record.plan === "string" && record.plan.trim().length > 0
    ? record.plan.trim()
    : undefined;
}

function exitPlanCaptureKey(input: {
  readonly toolUseId?: string | undefined;
  readonly planMarkdown: string;
}): string {
  return input.toolUseId && input.toolUseId.length > 0
    ? `tool:${input.toolUseId}`
    : `plan:${input.planMarkdown}`;
}

function tryParseJsonRecord(value: string): Record<string, unknown> | undefined {
  const result = decodeUnknownJsonStringExit(value);
  if (!Exit.isSuccess(result)) {
    return undefined;
  }
  const parsed = result.value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

function toolInputFingerprint(input: Record<string, unknown>): string | undefined {
  return encodeJsonStringForDiagnostics(input);
}

function toolResultStreamKind(itemType: CanonicalItemType): ClaudeToolResultStreamKind | undefined {
  switch (itemType) {
    case "command_execution":
      return "command_output";
    case "file_change":
      return "file_change_output";
    default:
      return undefined;
  }
}

function toolResultBlocksFromUserMessage(message: SDKMessage): Array<{
  readonly toolUseId: string;
  readonly block: Record<string, unknown>;
  readonly text: string;
  readonly isError: boolean;
}> {
  if (message.type !== "user") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const blocks: Array<{
    readonly toolUseId: string;
    readonly block: Record<string, unknown>;
    readonly text: string;
    readonly isError: boolean;
  }> = [];

  for (const entry of content) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const block = entry as Record<string, unknown>;
    if (block.type !== "tool_result") {
      continue;
    }

    const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
    if (!toolUseId) {
      continue;
    }

    blocks.push({
      toolUseId,
      block,
      text: extractTextContent(block.content),
      isError: block.is_error === true,
    });
  }

  return blocks;
}

function toSessionError(
  threadId: ThreadId,
  cause: unknown,
): ProviderAdapterSessionNotFoundError | ProviderAdapterSessionClosedError | undefined {
  const normalized = toMessage(cause, "").toLowerCase();
  if (normalized.includes("unknown session") || normalized.includes("not found")) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  if (normalized.includes("closed")) {
    return new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  return undefined;
}

function toRequestError(threadId: ThreadId, method: string, cause: unknown): ProviderAdapterError {
  const sessionError = toSessionError(threadId, cause);
  if (sessionError) {
    return sessionError;
  }
  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: toMessage(cause, `${method} failed`),
    cause,
  });
}

function sdkMessageType(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { type?: unknown };
  return typeof record.type === "string" ? record.type : undefined;
}

function sdkMessageSubtype(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { subtype?: unknown };
  return typeof record.subtype === "string" ? record.subtype : undefined;
}

function sdkNativeMethod(message: SDKMessage): string {
  const subtype = sdkMessageSubtype(message);
  if (subtype) {
    return `claude/${message.type}/${subtype}`;
  }

  if (message.type === "stream_event") {
    const streamType = sdkMessageType(message.event);
    if (streamType) {
      const deltaType =
        streamType === "content_block_delta"
          ? sdkMessageType((message.event as { delta?: unknown }).delta)
          : undefined;
      if (deltaType) {
        return `claude/${message.type}/${streamType}/${deltaType}`;
      }
      return `claude/${message.type}/${streamType}`;
    }
  }

  return `claude/${message.type}`;
}

function sdkNativeItemId(message: SDKMessage): string | undefined {
  if (message.type === "assistant") {
    const maybeId = (message.message as { id?: unknown }).id;
    if (typeof maybeId === "string") {
      return maybeId;
    }
    return undefined;
  }

  if (message.type === "user") {
    return toolResultBlocksFromUserMessage(message)[0]?.toolUseId;
  }

  if (message.type === "stream_event") {
    const event = message.event as {
      type?: unknown;
      content_block?: { id?: unknown };
    };
    if (event.type === "content_block_start" && typeof event.content_block?.id === "string") {
      return event.content_block.id;
    }
  }

  return undefined;
}

function sdkMessageTtftMs(message: SDKMessage): number | undefined {
  const candidate = (message as { ttft_ms?: unknown }).ttft_ms;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
    ? candidate
    : undefined;
}

export const makeClaudeAdapter = Effect.fn("makeClaudeAdapter")(function* (
  claudeSettings: ClaudeSettings,
  options?: ClaudeAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("claudeAgent");
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, options?.environment).pipe(
    Effect.provideService(Path.Path, path),
  );
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);

  const createQuery =
    options?.createQuery ??
    ((input: {
      readonly prompt: AsyncIterable<SDKUserMessage>;
      readonly options: ClaudeQueryOptions;
    }) =>
      query({
        prompt: input.prompt,
        options: input.options,
      }) as ClaudeQueryRuntime);

  const sessions = new Map<ThreadId, ClaudeSessionContext>();
  const adapterScope = yield* Scope.Scope;
  const boundedHandoff = yield* ProviderJournalBackpressure;
  const pendingTurnStarts = new Map<
    ThreadId,
    { submitted: Deferred.Deferred<void>; stopped: boolean; closingQuery?: Deferred.Deferred<void> }
  >();
  const runtimeEventQueue = boundedHandoff
    ? yield* Queue.bounded<ProviderRuntimeEvent>(PROVIDER_ADAPTER_EVENT_QUEUE_CAPACITY)
    : yield* Queue.unbounded<ProviderRuntimeEvent>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const nextEventId = Effect.map(Random.nextUUIDv4, (id) => EventId.make(id));
  const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });

  const offerRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.suspend(() => {
      const offer = Queue.offer(runtimeEventQueue, event).pipe(Effect.asVoid);
      const stdoutHandoff = sessions.get(event.threadId)?.nativeOutputHandoff;
      if (
        !stdoutHandoff ||
        Queue.sizeUnsafe(runtimeEventQueue) < PROVIDER_ADAPTER_EVENT_QUEUE_CAPACITY
      ) {
        return offer;
      }
      return Effect.acquireUseRelease(
        Effect.sync(stdoutHandoff.hold),
        () => offer,
        () => Effect.sync(stdoutHandoff.release),
      );
    });

  const notifyAuthStatusChanged = (failed: boolean): Effect.Effect<void> =>
    options?.onAuthStatusChanged
      ? options.onAuthStatusChanged(failed).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("claude.auth-status-notify-failed", {
              failed,
              cause: Cause.pretty(cause),
            }),
          ),
        )
      : Effect.void;

  const emitThreadTokenUsageUpdate = Effect.fn("emitThreadTokenUsageUpdate")(function* (
    context: ClaudeSessionContext,
    usage: ThreadTokenUsageSnapshot,
  ) {
    // Timing belongs to this emission only. A terminal context snapshot
    // spreads the remembered usage and must not replay the sample.
    const { responseGeneration, ...rememberedUsage } = usage;
    if (
      responseGeneration === undefined &&
      sameThreadTokenUsageSnapshot(context.lastKnownTokenUsage, usage)
    ) {
      return;
    }

    context.lastKnownTokenUsage = rememberedUsage;
    const usageStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "thread.token-usage.updated",
      eventId: usageStamp.eventId,
      provider: PROVIDER,
      createdAt: usageStamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      payload: {
        usage,
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const logNativeSdkMessage = Effect.fn("logNativeSdkMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (!nativeEventLogger) {
      return;
    }

    const observedAt = yield* nowIso;
    const itemId = sdkNativeItemId(message);

    yield* nativeEventLogger.write(
      {
        observedAt,
        event: {
          id:
            "uuid" in message && typeof message.uuid === "string"
              ? message.uuid
              : yield* Random.nextUUIDv4,
          kind: "notification",
          provider: PROVIDER,
          createdAt: observedAt,
          method: sdkNativeMethod(message),
          ...(typeof message.session_id === "string"
            ? { providerThreadId: message.session_id }
            : {}),
          ...(context.turnState && !isClaudeUnfinishedTaskAtResume(message)
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          ...(itemId ? { itemId: ProviderItemId.make(itemId) } : {}),
          payload:
            message.type === "system" && message.subtype === "session_writes_lost"
              ? { type: "system", subtype: "session_writes_lost" }
              : message,
        },
      },
      context.session.threadId,
    );
  });

  const snapshotThread = Effect.fn("snapshotThread")(function* (context: ClaudeSessionContext) {
    const threadId = context.session.threadId;
    if (!threadId) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "readThread",
        issue: "Session thread id is not initialized yet.",
      });
    }
    return {
      threadId,
      turns: context.turns.map((turn) => ({
        id: turn.id,
        items: [...turn.items],
      })),
    };
  });

  const updateResumeCursor = Effect.fn("updateResumeCursor")(function* (
    context: ClaudeSessionContext,
  ) {
    const threadId = context.session.threadId;
    if (!threadId) return;
    if (!context.resumeCursorDurable) return;

    const resumeCursor = {
      threadId,
      ...(context.resumeSessionId ? { resume: context.resumeSessionId } : {}),
      turnCount: context.resumeBaseTurnCount + context.turns.length,
    };

    context.session = {
      ...context.session,
      resumeCursor,
      updatedAt: yield* nowIso,
    };
  });

  const ensureAssistantTextBlock = Effect.fn("ensureAssistantTextBlock")(function* (
    context: ClaudeSessionContext,
    blockIndex: number,
    options?: {
      readonly fallbackText?: string;
      readonly streamClosed?: boolean;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState) {
      return undefined;
    }

    const existing = turnState.assistantTextBlocks.get(blockIndex);
    if (existing && !existing.completionEmitted) {
      if (existing.fallbackText.length === 0 && options?.fallbackText) {
        existing.fallbackText = options.fallbackText;
      }
      if (options?.streamClosed) {
        existing.streamClosed = true;
      }
      return { blockIndex, block: existing };
    }

    const block: AssistantTextBlockState = {
      itemId: yield* Random.nextUUIDv4,
      blockIndex,
      emittedTextDelta: false,
      fallbackText: options?.fallbackText ?? "",
      streamClosed: options?.streamClosed ?? false,
      completionEmitted: false,
    };
    turnState.assistantTextBlocks.set(blockIndex, block);
    turnState.assistantTextBlockOrder.push(block);
    return { blockIndex, block };
  });

  const createSyntheticAssistantTextBlock = Effect.fn("createSyntheticAssistantTextBlock")(
    function* (context: ClaudeSessionContext, fallbackText: string) {
      const turnState = context.turnState;
      if (!turnState) {
        return undefined;
      }

      const blockIndex = turnState.nextSyntheticAssistantBlockIndex;
      turnState.nextSyntheticAssistantBlockIndex -= 1;
      return yield* ensureAssistantTextBlock(context, blockIndex, {
        fallbackText,
        streamClosed: true,
      });
    },
  );

  const completeAssistantTextBlock = Effect.fn("completeAssistantTextBlock")(function* (
    context: ClaudeSessionContext,
    block: AssistantTextBlockState,
    options?: {
      readonly force?: boolean;
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState || block.completionEmitted) {
      return;
    }

    if (!options?.force && !block.streamClosed) {
      return;
    }

    if (!block.emittedTextDelta && block.fallbackText.length > 0) {
      const deltaStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "content.delta",
        eventId: deltaStamp.eventId,
        provider: PROVIDER,
        createdAt: deltaStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(block.itemId),
        payload: {
          streamKind: "assistant_text",
          delta: block.fallbackText,
        },
        providerRefs: nativeProviderRefs(context),
        ...(options?.rawMethod || options?.rawPayload
          ? {
              raw: {
                source: "claude.sdk.message" as const,
                ...(options.rawMethod ? { method: options.rawMethod } : {}),
                payload: options?.rawPayload,
              },
            }
          : {}),
      });
    }

    block.completionEmitted = true;
    if (turnState.assistantTextBlocks.get(block.blockIndex) === block) {
      turnState.assistantTextBlocks.delete(block.blockIndex);
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      itemId: asRuntimeItemId(block.itemId),
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        title: "Assistant message",
        ...(block.fallbackText.length > 0 ? { detail: block.fallbackText } : {}),
      },
      providerRefs: nativeProviderRefs(context),
      ...(options?.rawMethod || options?.rawPayload
        ? {
            raw: {
              source: "claude.sdk.message" as const,
              ...(options.rawMethod ? { method: options.rawMethod } : {}),
              payload: options?.rawPayload,
            },
          }
        : {}),
    });
  });

  const backfillAssistantTextBlocksFromSnapshot = Effect.fn(
    "backfillAssistantTextBlocksFromSnapshot",
  )(function* (context: ClaudeSessionContext, message: SDKMessage) {
    const turnState = context.turnState;
    if (!turnState) {
      return;
    }

    const snapshotTextBlocks = extractAssistantTextBlocks(message);
    if (snapshotTextBlocks.length === 0) {
      return;
    }

    const orderedBlocks = turnState.assistantTextBlockOrder.map((block) => ({
      blockIndex: block.blockIndex,
      block,
    }));

    for (const [position, text] of snapshotTextBlocks.entries()) {
      const existingEntry = orderedBlocks[position];
      const entry =
        existingEntry ??
        (yield* createSyntheticAssistantTextBlock(context, text).pipe(
          Effect.map((created) => {
            if (!created) {
              return undefined;
            }
            orderedBlocks.push(created);
            return created;
          }),
        ));
      if (!entry) {
        continue;
      }

      if (entry.block.fallbackText.length === 0) {
        entry.block.fallbackText = text;
      }

      if (entry.block.streamClosed && !entry.block.completionEmitted) {
        yield* completeAssistantTextBlock(context, entry.block, {
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }
  });

  const ensureThreadId = Effect.fn("ensureThreadId")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (typeof message.session_id !== "string" || message.session_id.length === 0) {
      return;
    }
    if (!hasDurableClaudeSessionId(message) || context.terminalAccessError !== undefined) {
      return;
    }
    const nextThreadId = message.session_id;
    context.resumeSessionId = message.session_id;
    yield* updateResumeCursor(context);

    if (context.lastThreadStartedId !== nextThreadId) {
      context.lastThreadStartedId = nextThreadId;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "thread.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          providerThreadId: nextThreadId,
        },
        providerRefs: {},
        raw: {
          source: "claude.sdk.message",
          method: "claude/thread/started",
          payload: {
            session_id: message.session_id,
          },
        },
      });
    }
  });

  const emitRuntimeError = Effect.fn("emitRuntimeError")(function* (
    context: ClaudeSessionContext,
    message: string,
    cause?: unknown,
  ) {
    if (cause !== undefined) {
      void cause;
    }
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "runtime.error",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message,
        class: "provider_error",
        ...(cause !== undefined ? { detail: cause } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const emitRuntimeWarning = Effect.fn("emitRuntimeWarning")(function* (
    context: ClaudeSessionContext,
    message: string,
    detail?: unknown,
    raw?: NonNullable<ProviderRuntimeEvent["raw"]>,
  ) {
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "runtime.warning",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message,
        ...(detail !== undefined ? { detail } : {}),
      },
      providerRefs: nativeProviderRefs(context),
      ...(raw ? { raw } : {}),
    });
  });

  const reportClaudeFastModeStatus = Effect.fn("reportClaudeFastModeStatus")(function* (
    context: ClaudeSessionContext,
    message: {
      readonly fast_mode_state?: FastModeState;
      readonly fast_mode_disabled_reason?: FastModeDisabledReason;
    },
  ) {
    if (!context.fastModeRequested) {
      return;
    }

    const state = message.fast_mode_state;
    const reason = message.fast_mode_disabled_reason;
    if (state === "on" && reason === undefined) {
      // Clear the dedupe key so a later cooldown or eligibility change remains
      // visible even when it repeats a status seen before this healthy period.
      context.lastFastModeNoticeKey = undefined;
      return;
    }

    const noticeKey = `${state ?? "unknown"}:${reason ?? "none"}`;
    if (context.lastFastModeNoticeKey === noticeKey) {
      return;
    }

    let notice: string | undefined;
    if (state === "cooldown") {
      notice =
        "Claude fast mode is cooling down after a rate limit; this session is continuing at standard speed.";
    } else if (reason !== undefined) {
      notice =
        "Claude could not activate the requested fast mode; this session is continuing at standard speed.";
    }
    if (notice === undefined) {
      return;
    }

    context.lastFastModeNoticeKey = noticeKey;
    yield* emitRuntimeWarning(context, notice, {
      fastModeState: state,
      fastModeDisabledReason: reason,
    });
  });

  const emitClaudeProcessStderr = Effect.fn("emitClaudeProcessStderr")(function* (
    context: ClaudeSessionContext,
    line: string,
  ) {
    const detail = {
      line,
      threadId: context.session.threadId,
      sessionStatus: context.session.status,
      ...(context.session.activeTurnId ? { activeTurnId: context.session.activeTurnId } : {}),
      ...(context.resumeSessionId ? { resumeSessionId: context.resumeSessionId } : {}),
      ...(context.turnState
        ? {
            sdkMessageCount: context.turnState.sdkMessageCount,
            promptQueuedAt: context.turnState.promptQueuedAt,
          }
        : {}),
    };
    yield* emitRuntimeWarning(context, "Claude process stderr.", detail, {
      source: "claude.sdk.message",
      method: "process/stderr",
      payload: detail,
    });
  });

  const recordTurnSdkMessage = Effect.fn("recordTurnSdkMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    const turnState = context.turnState;
    if (!turnState || isClaudeUnfinishedTaskAtResume(message)) {
      return;
    }

    const observedAt = yield* nowIso;
    const messageType = sdkMessageSubtype(message)
      ? `${message.type}:${sdkMessageSubtype(message)}`
      : message.type;
    const method = sdkNativeMethod(message);
    const ttftMs = sdkMessageTtftMs(message);

    turnState.sdkMessageCount += 1;
    if (!turnState.firstSdkMessageAt) {
      turnState.firstSdkMessageAt = observedAt;
      turnState.firstSdkMessageType = messageType;
      turnState.firstSdkMessageMethod = method;
      if (ttftMs !== undefined) {
        turnState.firstSdkMessageTtftMs = ttftMs;
      }
    }
    turnState.lastSdkMessageAt = observedAt;
    turnState.lastSdkMessageType = messageType;
    turnState.lastSdkMessageMethod = method;
  });

  const emitClaudeTurnStartStarvationWarning = Effect.fn("emitClaudeTurnStartStarvationWarning")(
    function* (context: ClaudeSessionContext, turnState: ClaudeTurnState, elapsedLabel: string) {
      const detail = {
        provider: PROVIDER,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        elapsed: elapsedLabel,
        startedAt: turnState.startedAt,
        promptQueuedAt: turnState.promptQueuedAt,
        promptTextBytes: turnState.promptTextBytes,
        promptAttachmentCount: turnState.promptAttachmentCount,
        sdkMessageCount: turnState.sdkMessageCount,
        warningCount: turnState.watchdogWarningsEmitted,
        sessionStatus: context.session.status,
        activeTurnId: context.session.activeTurnId,
        currentApiModelId: context.currentApiModelId,
        selectedContextWindowTokens: context.selectedContextWindowTokens,
        basePermissionMode: context.basePermissionMode,
        resumeSessionId: context.resumeSessionId,
        resumeCursor: context.session.resumeCursor,
        streamFiberAlive: context.streamFiber?.pollUnsafe() === undefined,
      };
      yield* emitRuntimeWarning(
        context,
        `Claude SDK has not emitted any messages ${elapsedLabel} after the user prompt was queued.`,
        detail,
        {
          source: "claude.sdk.message",
          method: "claude.turnStart/noSdkMessageYet",
          payload: detail,
        },
      );
    },
  );

  function scheduleClaudeTurnStartWatchdog(
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
  ): void {
    context.runFork(
      Effect.gen(function* () {
        for (const delay of CLAUDE_TURN_START_WATCHDOG_DELAYS) {
          yield* Effect.sleep(delay);
          if (
            context.stopped ||
            context.turnState !== turnState ||
            context.session.status !== "running" ||
            context.session.activeTurnId !== turnState.turnId
          ) {
            return;
          }
          if (turnState.sdkMessageCount > 0) {
            return;
          }

          turnState.watchdogWarningsEmitted += 1;
          yield* emitClaudeTurnStartStarvationWarning(context, turnState, delay);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("claude.turn-start-watchdog.failed", {
            threadId: context.session.threadId,
            turnId: turnState.turnId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
    );
  }

  const emitProposedPlanCompleted = Effect.fn("emitProposedPlanCompleted")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly planMarkdown: string;
      readonly toolUseId?: string | undefined;
      readonly rawSource: "claude.sdk.message" | "claude.sdk.permission";
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ) {
    const turnState = context.turnState;
    const planMarkdown = input.planMarkdown.trim();
    if (!turnState || planMarkdown.length === 0) {
      return;
    }

    const captureKey = exitPlanCaptureKey({
      toolUseId: input.toolUseId,
      planMarkdown,
    });
    if (turnState.capturedProposedPlanKeys.has(captureKey)) {
      return;
    }
    turnState.capturedProposedPlanKeys.add(captureKey);

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.proposed.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        planMarkdown,
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: input.toolUseId,
      }),
      raw: {
        source: input.rawSource,
        method: input.rawMethod,
        payload: input.rawPayload,
      },
    });
  });

  const finalizeTurnSegment = Effect.fn("finalizeTurnSegment")(function* (
    context: ClaudeSessionContext,
    status: ProviderRuntimeTurnStatus,
    result?: SDKResultMessage,
  ) {
    const turnState = context.turnState;
    if (!turnState) {
      return;
    }

    for (const [blockKey, tool] of context.inFlightTools.entries()) {
      const toolStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: toolStamp.eventId,
        provider: PROVIDER,
        createdAt: toolStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: status === "completed" ? "completed" : "failed",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: tool.input,
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/result",
          payload: result ?? { status },
        },
      });
      context.inFlightTools.delete(blockKey);
    }
    // Clear any remaining stale entries (e.g. from interrupted content blocks).
    context.inFlightTools.clear();

    for (const block of turnState.assistantTextBlockOrder) {
      yield* completeAssistantTextBlock(context, block, {
        force: true,
        rawMethod: "claude/result",
        rawPayload: result ?? { status },
      });
    }

    // A streaming-input query emits one result per dequeued user-message batch.
    // A Cafe steer can therefore produce another assistant response with block
    // index zero while the same Cafe turn remains active. Retain accumulated
    // turn items, diagnostics, and the canonical turn id, but reset all state
    // whose identifiers are scoped to one Claude response segment.
    turnState.assistantTextBlocks.clear();
    turnState.assistantTextBlockOrder.splice(0);
    turnState.nextSyntheticAssistantBlockIndex = -1;
  });

  const completeTurn = Effect.fn("completeTurn")(function* (
    context: ClaudeSessionContext,
    status: ProviderRuntimeTurnStatus,
    errorMessage?: string,
    result?: SDKResultMessage,
    options?: { readonly segmentAlreadyFinalized?: boolean },
  ) {
    const resultContextWindow = maxClaudeContextWindowFromModelUsage(result?.modelUsage);
    const effectiveContextWindow =
      context.selectedContextWindowTokens ?? resultContextWindow ?? context.lastKnownContextWindow;
    if (effectiveContextWindow !== undefined) {
      context.lastKnownContextWindow = effectiveContextWindow;
    }

    // The SDK's result.usage aggregates main-loop requests within one turn.
    // Keep message-level usage as the context-window estimate and retain the
    // existing turn aggregates for diagnostics. Broader cumulative modelUsage
    // goes through the separate accounting event, including intermediate results.
    const accumulatedSnapshot = normalizeClaudeTokenUsage(
      result?.usage,
      effectiveContextWindow,
      true,
    );
    const accumulatedTotalProcessedTokens =
      accumulatedSnapshot?.totalProcessedTokens ?? accumulatedSnapshot?.usedTokens;
    const lastGoodUsage = context.lastKnownTokenUsage;
    const maxTokens = effectiveContextWindow;
    const usageSnapshot: ThreadTokenUsageSnapshot | undefined = lastGoodUsage
      ? {
          ...lastGoodUsage,
          ...(typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
            ? { maxTokens }
            : {}),
          ...(typeof accumulatedTotalProcessedTokens === "number" &&
          Number.isFinite(accumulatedTotalProcessedTokens) &&
          accumulatedTotalProcessedTokens > lastGoodUsage.usedTokens
            ? {
                totalProcessedTokens: accumulatedTotalProcessedTokens,
              }
            : {}),
          ...(accumulatedSnapshot?.totalCachedInputTokens !== undefined
            ? { totalCachedInputTokens: accumulatedSnapshot.totalCachedInputTokens }
            : {}),
          ...(accumulatedSnapshot?.totalCacheWriteInputTokens !== undefined
            ? {
                totalCacheWriteInputTokens: accumulatedSnapshot.totalCacheWriteInputTokens,
              }
            : {}),
        }
      : accumulatedSnapshot;

    const turnState = context.turnState;
    if (!turnState) {
      if (usageSnapshot) {
        yield* emitThreadTokenUsageUpdate(context, usageSnapshot);
      }

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          state: status,
          ...(context.session.resumeCursor !== undefined
            ? { resumeCursor: context.session.resumeCursor }
            : {}),
          ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
          ...(result?.usage ? { usage: result.usage } : {}),
          ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
          ...(typeof result?.total_cost_usd === "number"
            ? { totalCostUsd: result.total_cost_usd }
            : {}),
          ...(errorMessage ? { errorMessage } : {}),
        },
        providerRefs: {},
      });
      return;
    }

    if (options?.segmentAlreadyFinalized !== true) {
      yield* finalizeTurnSegment(context, status, result);
    }

    const zeroTurnExecutionFailure =
      result !== undefined && isZeroTurnClaudeExecutionFailure(result);
    if (!zeroTurnExecutionFailure) {
      context.turns.push({
        id: turnState.turnId,
        items: [...turnState.items],
      });
    }
    context.resumeCursorDurable = true;
    yield* updateResumeCursor(context);

    if (usageSnapshot) {
      yield* emitThreadTokenUsageUpdate(context, usageSnapshot);
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        state: status,
        ...(context.session.resumeCursor !== undefined
          ? { resumeCursor: context.session.resumeCursor }
          : {}),
        ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
        ...(result?.usage ? { usage: result.usage } : {}),
        ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
        ...(typeof result?.total_cost_usd === "number"
          ? { totalCostUsd: result.total_cost_usd }
          : {}),
        ...(errorMessage ? { errorMessage } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });

    const updatedAt = yield* nowIso;
    context.deferredTurnResult = undefined;
    context.turnState = undefined;
    context.session = {
      ...context.session,
      status: "ready",
      activeTurnId: undefined,
      updatedAt,
      ...(status === "failed" && errorMessage ? { lastError: errorMessage } : {}),
    };
    yield* updateResumeCursor(context);
  });

  const handleStreamEvent = Effect.fn("handleStreamEvent")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "stream_event") {
      return;
    }

    const { event } = message;
    if (event.type === "message_start" && context.turnState !== undefined) {
      // A streamed Messages API response proves the prompt reached the API, so
      // a later context-window refusal in this turn must not be auto-retried.
      context.turnState.assistantOutputObserved = true;
    }
    // A non-empty `parent_tool_use_id` means these blocks belong to a
    // sub-agent's turn, not the orchestrator's. Treat only a non-empty string
    // as attribution so a malformed value degrades to "unattributed" rather
    // than inventing a delegating tool that does not exist.
    const parentToolUseId =
      typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id.length > 0
        ? message.parent_tool_use_id
        : undefined;
    // Usage on a sub-agent's stream describes that child's fresh context, not
    // the orchestrator's. Replacing the thread's last-known usage with it made
    // the context-window meter drop to the child's size and flap for the rest
    // of the turn.
    if (parentToolUseId === undefined) {
      const responseGeneration = matchesClaudeAccountingConversation(context, message.session_id)
        ? observeClaudeResponseGeneration(
            context.responseGenerationClock,
            event,
            yield* Clock.currentTimeMillis,
          )
        : undefined;
      const normalizedUsage = normalizeClaudeMessageTokenUsage(
        claudeStreamEventUsagePayload(message),
        context.selectedContextWindowTokens ?? context.lastKnownContextWindow,
      );
      if (normalizedUsage) {
        yield* emitThreadTokenUsageUpdate(
          context,
          responseGeneration ? { ...normalizedUsage, responseGeneration } : normalizedUsage,
        );
      }
    }

    if (event.type === "content_block_delta") {
      if (
        (event.delta.type === "text_delta" || event.delta.type === "thinking_delta") &&
        context.turnState
      ) {
        if (parentToolUseId !== undefined) {
          // The Agent SDK withholds sub-agent prose by default; if a build ever
          // forwards it, its block indexes restart at 0 and would splice into
          // (or prematurely close) the orchestrator's own text block at the
          // same index. Delegated tool blocks are keyed separately below.
          return;
        }
        const deltaText =
          event.delta.type === "text_delta"
            ? event.delta.text
            : typeof event.delta.thinking === "string"
              ? event.delta.thinking
              : "";
        if (deltaText.length === 0) {
          return;
        }
        const streamKind = streamKindFromDeltaType(event.delta.type);
        const assistantBlockEntry =
          event.delta.type === "text_delta"
            ? yield* ensureAssistantTextBlock(context, event.index)
            : context.turnState.assistantTextBlocks.get(event.index)
              ? {
                  blockIndex: event.index,
                  block: context.turnState.assistantTextBlocks.get(
                    event.index,
                  ) as AssistantTextBlockState,
                }
              : undefined;
        if (assistantBlockEntry?.block && event.delta.type === "text_delta") {
          assistantBlockEntry.block.emittedTextDelta = true;
        }
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          ...(assistantBlockEntry?.block
            ? {
                itemId: asRuntimeItemId(assistantBlockEntry.block.itemId),
              }
            : {}),
          payload: {
            streamKind,
            delta: deltaText,
          },
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta",
            payload: message,
          },
        });
        return;
      }

      if (event.delta.type === "input_json_delta") {
        const blockKey = claudeStreamBlockKey(parentToolUseId, event.index);
        const tool = context.inFlightTools.get(blockKey);
        if (!tool || typeof event.delta.partial_json !== "string") {
          return;
        }

        const partialInputJson = tool.partialInputJson + event.delta.partial_json;
        const parsedInput = tryParseJsonRecord(partialInputJson);
        const detail = parsedInput ? summarizeToolRequest(tool.toolName, parsedInput) : tool.detail;
        let nextTool: ToolInFlight = {
          ...tool,
          partialInputJson,
          ...(parsedInput ? { input: parsedInput } : {}),
          ...(detail ? { detail } : {}),
        };

        const nextFingerprint =
          parsedInput && Object.keys(parsedInput).length > 0
            ? toolInputFingerprint(parsedInput)
            : undefined;
        context.inFlightTools.set(blockKey, nextTool);

        if (
          !parsedInput ||
          !nextFingerprint ||
          tool.lastEmittedInputFingerprint === nextFingerprint
        ) {
          return;
        }

        nextTool = {
          ...nextTool,
          lastEmittedInputFingerprint: nextFingerprint,
        };
        context.inFlightTools.set(blockKey, nextTool);

        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "item.updated",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          itemId: asRuntimeItemId(nextTool.itemId),
          payload: {
            itemType: nextTool.itemType,
            status: "inProgress",
            title: nextTool.title,
            ...(nextTool.detail ? { detail: nextTool.detail } : {}),
            data: {
              toolName: nextTool.toolName,
              input: nextTool.input,
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: nextTool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta/input_json_delta",
            payload: message,
          },
        });

        // Emit plan update when TodoWrite input is parsed
        if (parsedInput && isTodoTool(nextTool.toolName)) {
          const planSteps = extractPlanStepsFromTodoInput(parsedInput);
          if (planSteps && planSteps.length > 0) {
            const planStamp = yield* makeEventStamp();
            yield* offerRuntimeEvent({
              type: "turn.plan.updated",
              eventId: planStamp.eventId,
              provider: PROVIDER,
              createdAt: planStamp.createdAt,
              threadId: context.session.threadId,
              ...(context.turnState
                ? {
                    turnId: asCanonicalTurnId(context.turnState.turnId),
                  }
                : {}),
              payload: {
                plan: planSteps,
              },
              providerRefs: nativeProviderRefs(context),
            });
          }
        }
      }
      return;
    }

    if (event.type === "content_block_start") {
      const { index, content_block: block } = event;
      if (block.type === "text") {
        if (parentToolUseId !== undefined) {
          return;
        }
        yield* ensureAssistantTextBlock(context, index, {
          fallbackText: extractContentBlockText(block),
        });
        return;
      }
      if (
        block.type !== "tool_use" &&
        block.type !== "server_tool_use" &&
        block.type !== "mcp_tool_use"
      ) {
        return;
      }

      const toolName = block.name;
      const itemType = classifyToolItemType(toolName, block.type);
      const toolInput =
        typeof block.input === "object" && block.input !== null
          ? (block.input as Record<string, unknown>)
          : {};
      const itemId = block.id;
      const detail = summarizeToolRequest(toolName, toolInput, itemType);
      const inputFingerprint =
        Object.keys(toolInput).length > 0 ? toolInputFingerprint(toolInput) : undefined;

      const tool: ToolInFlight = {
        itemId,
        itemType,
        toolName,
        title: titleForTool(itemType),
        detail,
        input: toolInput,
        partialInputJson: "",
        ...(inputFingerprint ? { lastEmittedInputFingerprint: inputFingerprint } : {}),
        ...(parentToolUseId ? { parentToolUseId } : {}),
      };
      context.inFlightTools.set(claudeStreamBlockKey(parentToolUseId, index), tool);

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: toolInput,
            ...(tool.parentToolUseId ? { parentToolUseId: tool.parentToolUseId } : {}),
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/stream_event/content_block_start",
          payload: message,
        },
      });
      return;
    }

    if (event.type === "content_block_stop") {
      const { index } = event;
      // Sub-agent blocks never own an assistant text block (see the delta and
      // start guards), so their stop must not close the orchestrator's block at
      // the same index.
      const assistantBlock =
        parentToolUseId === undefined
          ? context.turnState?.assistantTextBlocks.get(index)
          : undefined;
      if (assistantBlock) {
        assistantBlock.streamClosed = true;
        yield* completeAssistantTextBlock(context, assistantBlock, {
          rawMethod: "claude/stream_event/content_block_stop",
          rawPayload: message,
        });
        return;
      }
      const tool = context.inFlightTools.get(claudeStreamBlockKey(parentToolUseId, index));
      if (!tool) {
        return;
      }
    }
  });

  const handleUserMessage = Effect.fn("handleUserMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "user") {
      return;
    }

    if (context.turnState) {
      context.turnState.items.push(message.message);
    }

    for (const toolResult of toolResultBlocksFromUserMessage(message)) {
      const toolEntry = Array.from(context.inFlightTools.entries()).find(
        ([, tool]) => tool.itemId === toolResult.toolUseId,
      );
      if (!toolEntry) {
        continue;
      }

      const [blockKey, tool] = toolEntry;
      const itemStatus = toolResult.isError ? "failed" : "completed";
      const toolData = {
        toolName: tool.toolName,
        input: tool.input,
        result: toolResult.block,
      };

      const updatedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.updated",
        eventId: updatedStamp.eventId,
        provider: PROVIDER,
        createdAt: updatedStamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: toolResult.isError ? "failed" : "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolData,
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });

      const streamKind = toolResultStreamKind(tool.itemType);
      if (streamKind && toolResult.text.length > 0 && context.turnState) {
        const deltaStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: deltaStamp.eventId,
          provider: PROVIDER,
          createdAt: deltaStamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          itemId: asRuntimeItemId(tool.itemId),
          payload: {
            streamKind,
            delta: toolResult.text,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: tool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
        });
      }

      const completedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: completedStamp.eventId,
        provider: PROVIDER,
        createdAt: completedStamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: itemStatus,
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolData,
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });

      context.inFlightTools.delete(blockKey);
    }
  });

  /**
   * End a context-window recovery (or a refusal that cannot be recovered) with
   * the fixed actionable failure. Callers finalize segment-local state first.
   * If unrelated Cafe input is still queued, follow the normal deferred-result
   * path so that input keeps its own lifecycle instead of being orphaned.
   */
  const failClaudeContextRecovery = Effect.fn("failClaudeContextRecovery")(function* (
    context: ClaudeSessionContext,
    reason: "compact-failed" | "compact-not-run" | "queue-unavailable",
    result?: SDKResultMessage,
  ) {
    yield* Effect.logWarning("claude.contextRecovery.failed", {
      threadId: context.session.threadId,
      providerInstanceId: boundInstanceId,
      reason,
      pendingPromptCount: context.promptLifecycleByUuid.size,
    });
    if (context.promptLifecycleByUuid.size > 0) {
      yield* emitRuntimeWarning(
        context,
        "Claude context-window recovery failed; an already-queued follow-up remains active.",
        { reason, pendingPromptCount: context.promptLifecycleByUuid.size },
      );
      context.deferredTurnResult = {
        status: "failed",
        ...(result !== undefined ? { result } : {}),
        errorMessage: CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE,
      };
      return;
    }
    yield* emitRuntimeError(context, CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE);
    yield* completeTurn(context, "failed", CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE, result, {
      segmentAlreadyFinalized: true,
    });
  });

  /**
   * Begin the single compact-and-retry attempt for a refused user prompt.
   *
   * The canonical Cafe turn stays active: only segment-local stream/tool state
   * is finalized, exactly as for a Claude result that precedes a queued steer.
   * Callers must already have established delivery proof
   * (`claudeContextRecoveryDeliveryProof`).
   */
  const startClaudeContextRecovery = Effect.fn("startClaudeContextRecovery")(function* (
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
    result: SDKResultMessage,
    deliveryProof: "synthetic-refusal" | "zero-usage-result",
  ) {
    const compactUuid = yield* Random.nextUUIDv4;
    const recovery: ClaudeContextRecoveryState = {
      compactUuid,
      stage: "compacting",
      cancelled: false,
      awaitingLateCompactResult: false,
    };
    turnState.contextRecovery = recovery;
    turnState.promptTooLongRefusalObserved = false;
    context.deferredTurnResult = undefined;
    yield* finalizeTurnSegment(context, "failed", result);
    yield* emitRuntimeWarning(
      context,
      "Claude refused the prompt because the conversation exceeded the selected context window; compacting and retrying once.",
      {
        deliveryProof,
        ...(context.selectedContextWindowTokens !== undefined
          ? { selectedContextWindowTokens: context.selectedContextWindowTokens }
          : {}),
      },
    );
    yield* Effect.logInfo("claude.contextRecovery.compactQueued", {
      threadId: context.session.threadId,
      providerInstanceId: boundInstanceId,
      deliveryProof,
    });

    context.promptLifecycleByUuid.set(compactUuid, "submitted");
    const offered = yield* Queue.offer(context.promptQueue, {
      type: "message",
      message: buildClaudeCompactCommandMessage(compactUuid),
    });
    if (!offered) {
      context.promptLifecycleByUuid.delete(compactUuid);
      yield* failClaudeContextRecovery(context, "queue-unavailable", result);
    }
  });

  /**
   * After a successful recovery compaction, resubmit the refused prompt exactly
   * once. The message is the original SDK user message object with only a fresh
   * UUID: content (text, images, attachments) is byte-identical and the
   * `origin: { kind: "human" }` stamp is preserved because this is still the
   * operator's own input, merely delivered for the first time.
   */
  const queueClaudeContextRecoveryRetry = Effect.fn("queueClaudeContextRecoveryRetry")(function* (
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
    recovery: ClaudeContextRecoveryState,
    result?: SDKResultMessage,
  ) {
    const originalPromptMessage = turnState.originalPromptMessage;
    if (recovery.cancelled || recovery.stage !== "compacting" || !originalPromptMessage) {
      return;
    }
    const retryUuid = yield* Random.nextUUIDv4;
    recovery.stage = "retrying";
    recovery.retryUuid = retryUuid;
    turnState.promptTooLongRefusalObserved = false;

    context.promptLifecycleByUuid.set(retryUuid, "submitted");
    const retryMessage: SDKUserMessage = {
      ...originalPromptMessage,
      uuid: retryUuid as NonNullable<SDKUserMessage["uuid"]>,
    };
    const offered = yield* Queue.offer(context.promptQueue, {
      type: "message",
      message: retryMessage,
    });
    if (!offered) {
      context.promptLifecycleByUuid.delete(retryUuid);
      yield* failClaudeContextRecovery(context, "queue-unavailable", result);
      return;
    }
    yield* emitRuntimeWarning(
      context,
      "Claude compacted the conversation; retrying the refused prompt once.",
      { compactOutcome: recovery.compactOutcome ?? "unreported" },
    );
    yield* Effect.logInfo("claude.contextRecovery.retryQueued", {
      threadId: context.session.threadId,
      providerInstanceId: boundInstanceId,
      compactOutcome: recovery.compactOutcome ?? "unreported",
    });
  });

  /** Settle the result produced by the recovery `/compact` command. */
  const handleClaudeContextRecoveryCompactResult = Effect.fn(
    "handleClaudeContextRecoveryCompactResult",
  )(function* (
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
    recovery: ClaudeContextRecoveryState,
    result: SDKResultMessage,
  ) {
    context.promptLifecycleByUuid.delete(recovery.compactUuid);
    if (recovery.awaitingLateCompactResult) {
      // Recovery already advanced on the compact's lifecycle frame and the
      // retry is queued; this late result carries no further decision.
      recovery.awaitingLateCompactResult = false;
      yield* Effect.logInfo("claude.contextRecovery.lateCompactResultAbsorbed", {
        threadId: context.session.threadId,
        providerInstanceId: boundInstanceId,
        isError: result.is_error === true,
      });
      return;
    }

    yield* finalizeTurnSegment(context, result.is_error === true ? "failed" : "completed", result);
    if (recovery.cancelled || isInterruptedResult(result)) {
      // An explicit Stop arrived while compaction was pending or running. Stop
      // is authoritative: never queue the retry afterwards.
      yield* completeTurn(context, "interrupted", undefined, result, {
        segmentAlreadyFinalized: true,
      });
      return;
    }
    if (result.is_error === true || recovery.compactOutcome === "failed") {
      yield* failClaudeContextRecovery(context, "compact-failed", result);
      return;
    }
    yield* queueClaudeContextRecoveryRetry(context, turnState, recovery, result);
  });

  const handleCommandLifecycleMessage = Effect.fn("handleCommandLifecycleMessage")(function* (
    context: ClaudeSessionContext,
    message: ClaudeCommandLifecycleMessage,
  ) {
    const previousState = context.promptLifecycleByUuid.get(message.command_uuid);
    if (previousState === undefined) {
      // Claude can report lifecycle for internally queued commands. Upstream's
      // interrupt contract explicitly requires clients to ignore unknown UUIDs.
      return;
    }

    if (isTerminalClaudeCommandLifecycleState(message.state)) {
      context.promptLifecycleByUuid.delete(message.command_uuid);
    } else {
      context.promptLifecycleByUuid.set(message.command_uuid, message.state);
    }

    if (message.state === "started" && context.deferredTurnResult !== undefined) {
      // A queued message promoted after the preceding result owns a new Claude
      // response segment and will emit its own result. Retire the older deferred
      // boundary so a later lifecycle-completed frame cannot close Cafe's turn
      // before this newly started segment reports its terminal result. For a
      // coalesced batch, every member is already `started` before the shared
      // result arrives, so this branch does not discard the batch result.
      context.deferredTurnResult = undefined;
    }

    if (
      message.state === "completed" &&
      context.promptLifecycleByUuid.size === 0 &&
      context.deferredTurnResult !== undefined
    ) {
      // Claude can coalesce several queued user messages into one model turn.
      // In that case a single result represents the batch while lifecycle
      // frames retire every UUID. Complete only after the final tracked UUID
      // reaches terminal state; the response segment was already finalized
      // when its result arrived, so doing so again would duplicate item events.
      const deferred = context.deferredTurnResult;
      context.deferredTurnResult = undefined;
      yield* completeTurn(context, deferred.status, deferred.errorMessage, deferred.result, {
        segmentAlreadyFinalized: true,
      });
    }

    const turnState = context.turnState;
    const recovery = turnState?.contextRecovery;
    if (
      turnState !== undefined &&
      recovery !== undefined &&
      recovery.stage === "compacting" &&
      !recovery.cancelled &&
      message.command_uuid === recovery.compactUuid &&
      isTerminalClaudeCommandLifecycleState(message.state)
    ) {
      // The compact command's terminal lifecycle frame can precede (or replace)
      // its result. Advance only when the outcome is known; an unreported
      // outcome waits for the compact result instead.
      if (message.state === "cancelled" || message.state === "discarded") {
        yield* finalizeTurnSegment(context, "failed");
        yield* failClaudeContextRecovery(context, "compact-not-run");
        return;
      }
      if (recovery.compactOutcome === "failed") {
        context.lateRecoveryCompactUuid = recovery.compactUuid;
        yield* finalizeTurnSegment(context, "failed");
        yield* failClaudeContextRecovery(context, "compact-failed");
        return;
      }
      if (recovery.compactOutcome === "success") {
        recovery.awaitingLateCompactResult = true;
        yield* finalizeTurnSegment(context, "completed");
        yield* queueClaudeContextRecoveryRetry(context, turnState, recovery);
        return;
      }
    }

    if (message.state === "discarded") {
      yield* Effect.logWarning("claude.commandLifecycle.discarded", {
        threadId: context.session.threadId,
        providerInstanceId: boundInstanceId,
        previousState,
      });
      yield* emitRuntimeWarning(
        context,
        "Claude exited before a tracked queued input reached a terminal lifecycle state.",
        {
          previousState,
          state: message.state,
        },
      );
    }
  });

  const handleAssistantMessage = Effect.fn("handleAssistantMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "assistant") {
      return;
    }
    const terminalAccessError = claudeTerminalAccessErrorFromAssistantMessage(message);
    if (terminalAccessError !== undefined) {
      const shouldNotify = context.terminalAccessError === undefined;
      context.terminalAccessError = terminalAccessError;
      if (shouldNotify) {
        yield* notifyAuthStatusChanged(true);
      }
      const accountOnHold = terminalAccessError === "account_on_hold";
      yield* emitRuntimeWarning(
        context,
        accountOnHold
          ? "Claude reported that the account is on hold; suppressing its synthetic assistant error and retiring this session."
          : "Claude authentication failed; suppressing Claude Code's synthetic assistant error and retiring this stale session.",
        {
          ...(accountOnHold ? {} : { apiErrorStatus: 401 }),
          error: terminalAccessError,
          sessionId: typeof message.session_id === "string" ? message.session_id : undefined,
        },
        {
          source: "claude.sdk.message",
          method: `claude/assistant/${terminalAccessError}`,
          payload: message,
        },
      );
      return;
    }

    if (context.turnState !== undefined && isClaudePromptTooLongRefusalAssistantMessage(message)) {
      // Claude Code's local "Prompt is too long" refusal is not model output.
      // The matching result either starts one compact-and-retry attempt or
      // fails the turn with actionable guidance, so the bare synthetic text
      // must never become assistant chat content (nor its all-zero usage a
      // context-window update). Unlike an access failure, the session and its
      // credentials stay healthy: no auth notification and no retirement.
      context.turnState.promptTooLongRefusalObserved = true;
      yield* Effect.logInfo("claude.contextRecovery.syntheticRefusalSuppressed", {
        threadId: context.session.threadId,
        providerInstanceId: boundInstanceId,
        recoveryAttempted: context.turnState.contextRecovery !== undefined,
      });
      return;
    }

    // Auto-start a synthetic turn for assistant messages that arrive without
    // an active turn (e.g., background agent/subagent responses between user prompts).
    if (!context.turnState) {
      const turnId = TurnId.make(yield* Random.nextUUIDv4);
      const startedAt = yield* nowIso;
      context.turnState = makeClaudeTurnState({
        turnId,
        startedAt,
        origin: "synthetic",
      });
      context.session = {
        ...context.session,
        status: "running",
        activeTurnId: turnId,
        updatedAt: startedAt,
      };
      const turnStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.started",
        eventId: turnStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: turnStartedStamp.createdAt,
        threadId: context.session.threadId,
        turnId,
        payload: {},
        providerRefs: {
          ...nativeProviderRefs(context),
          providerTurnId: turnId,
        },
        raw: {
          source: "claude.sdk.message",
          method: "claude/synthetic-turn-start",
          payload: {},
        },
      });
    }

    const normalizedUsage = normalizeClaudeMessageTokenUsage(
      claudeAssistantUsagePayload(message),
      context.selectedContextWindowTokens ?? context.lastKnownContextWindow,
    );
    if (normalizedUsage) {
      yield* emitThreadTokenUsageUpdate(context, normalizedUsage);
    }

    const content = message.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const toolUse = block as {
          type?: unknown;
          id?: unknown;
          name?: unknown;
          input?: unknown;
        };
        if (toolUse.type !== "tool_use" || toolUse.name !== "ExitPlanMode") {
          continue;
        }
        const planMarkdown = extractExitPlanModePlan(toolUse.input);
        if (!planMarkdown) {
          continue;
        }
        yield* emitProposedPlanCompleted(context, {
          planMarkdown,
          toolUseId: typeof toolUse.id === "string" ? toolUse.id : undefined,
          rawSource: "claude.sdk.message",
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }

    if (context.turnState) {
      context.turnState.assistantOutputObserved = true;
      context.turnState.items.push(message.message);
      // Agent SDK 0.3.215 can mark this snapshot `aborted` when interruption
      // truncates it before stop_reason. The partial text is still user-visible
      // output worth preserving; only the later result/interrupt event may
      // terminalize the turn.
      yield* backfillAssistantTextBlocksFromSnapshot(context, message);
    }

    context.lastAssistantUuid = message.uuid;
    yield* updateResumeCursor(context);
  });

  const handleResultMessage = Effect.fn("handleResultMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "result") {
      return;
    }

    yield* reportClaudeFastModeStatus(context, message);

    if (context.lateRecoveryCompactUuid !== undefined) {
      const correlatedUuid = claudeResultUserMessageUuid(message);
      const isLateCompactResult =
        correlatedUuid !== undefined
          ? correlatedUuid === context.lateRecoveryCompactUuid
          : context.turnState === undefined &&
            typeof (message as Record<string, unknown>).local_command === "string";
      if (isLateCompactResult) {
        // The recovery turn was already settled from the compact command's
        // lifecycle frame; do not settle anything a second time.
        context.lateRecoveryCompactUuid = undefined;
        return;
      }
    }

    const activeRecovery = context.turnState?.contextRecovery;
    if (
      context.turnState !== undefined &&
      activeRecovery !== undefined &&
      isClaudeContextRecoveryCompactResult(message, activeRecovery) &&
      (activeRecovery.stage === "compacting" || activeRecovery.awaitingLateCompactResult)
    ) {
      yield* handleClaudeContextRecoveryCompactResult(
        context,
        context.turnState,
        activeRecovery,
        message,
      );
      return;
    }

    // Claude Code refuses locally, before any Messages API request, when the
    // resumed conversation plus the new prompt exceeds the selected context
    // window. That refusal is never a successful turn, and its raw provider
    // text ("Prompt is too long") is replaced by actionable guidance.
    const promptTooLong = isClaudePromptTooLongResult(message);
    const resultStatus = turnStatusFromResult(message);
    const status = promptTooLong && resultStatus === "completed" ? "failed" : resultStatus;
    const resultErrors = "errors" in message && Array.isArray(message.errors) ? message.errors : [];
    const terminalAccessError: ClaudeTerminalAccessError | undefined =
      context.terminalAccessError ??
      (isClaudeAuthFailureResult(message) ? "authentication_failed" : undefined);
    const terminalAccessFailure = terminalAccessError !== undefined;
    const shouldNotifyTerminalAccessFailure =
      terminalAccessFailure && context.terminalAccessError === undefined;
    const errorMessage =
      status !== "completed"
        ? terminalAccessError === "account_on_hold"
          ? "Claude account is on hold. Review the account status before trying again."
          : promptTooLong
            ? CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE
            : (resultPrimaryError(message) ?? resultErrors[0] ?? "Claude turn failed.")
        : undefined;
    const completedPromptUuid = consumeClaudeResultPrompt(context, message);
    const hasQueuedCafeInput = context.promptLifecycleByUuid.size > 0;

    if (promptTooLong && status !== "interrupted" && !terminalAccessFailure) {
      const turnState = context.turnState;
      // Automatic resend is an exception to the rule that Cafe never resends a
      // user prompt unless it is durably proven the provider never received
      // it. It is allowed here ONLY because Claude Code's synthetic refusal
      // (model `<synthetic>`, all-zero usage, written ~30 ms after the user
      // record with no API call) or an all-zero-usage result proves the
      // Messages API never received this prompt, and no model output or tool
      // activity was observed in the turn. `terminal_reason` alone only
      // identifies the refusal; it is not delivery proof. The resend is
      // further limited to: the user's own original prompt (the result
      // correlates to the turn's prompt UUID), no other Cafe input queued
      // behind it (queued steers make the refused input ambiguous), and one
      // attempt per turn.
      const deliveryProof =
        turnState !== undefined
          ? claudeContextRecoveryDeliveryProof(turnState, message)
          : undefined;
      if (
        turnState !== undefined &&
        turnState.origin === "user" &&
        turnState.contextRecovery === undefined &&
        turnState.originalPromptMessage !== undefined &&
        completedPromptUuid === turnState.turnId &&
        !hasQueuedCafeInput &&
        deliveryProof !== undefined
      ) {
        yield* startClaudeContextRecovery(context, turnState, message, deliveryProof);
        return;
      }
      yield* Effect.logWarning("claude.contextRecovery.notAttempted", {
        threadId: context.session.threadId,
        providerInstanceId: boundInstanceId,
        hasTurn: turnState !== undefined,
        userTurn: turnState?.origin === "user",
        recoveryAlreadyAttempted: turnState?.contextRecovery !== undefined,
        refusedPromptIdentified:
          turnState !== undefined && completedPromptUuid === turnState.turnId,
        pendingPromptCount: context.promptLifecycleByUuid.size,
        deliveryProven: deliveryProof !== undefined,
      });
    }

    if (status === "failed") {
      if (promptTooLong && !terminalAccessFailure && !hasQueuedCafeInput) {
        // Unrecoverable context-window refusal (a second refusal after the one
        // recovery attempt, unproven delivery, or an ambiguous prompt). The
        // user must act — select the 1M window or start a new thread — so this
        // is a real error rather than a zero-turn work-log diagnostic.
        yield* emitRuntimeError(context, CLAUDE_CONTEXT_RECOVERY_FAILED_MESSAGE);
      } else if (isZeroTurnClaudeExecutionFailure(message)) {
        const detail = {
          errors: resultErrors,
          resumeSessionId: context.resumeSessionId,
          failedSessionId: typeof message.session_id === "string" ? message.session_id : undefined,
        };
        yield* emitRuntimeWarning(
          context,
          "Claude returned a zero-turn pre-run failure; preserving the previous resume session.",
          detail,
          {
            source: "claude.sdk.message",
            method: "claude/result/zero-turn-failure",
            payload: message,
          },
        );
      } else if (terminalAccessFailure) {
        context.terminalAccessError = terminalAccessError;
        if (shouldNotifyTerminalAccessFailure) {
          yield* notifyAuthStatusChanged(true);
        }
        const accountOnHold = terminalAccessError === "account_on_hold";
        yield* emitRuntimeWarning(
          context,
          accountOnHold
            ? "Claude reported that the account is on hold; retiring this session until the account is available again."
            : "Claude authentication failed; retiring this stale Claude session so the next turn starts with current login material.",
          {
            ...(accountOnHold ? {} : { apiErrorStatus: 401 }),
            error: terminalAccessError,
            sessionId: typeof message.session_id === "string" ? message.session_id : undefined,
          },
          {
            source: "claude.sdk.message",
            method: `claude/result/${terminalAccessError}`,
            payload: message,
          },
        );
      } else if (hasQueuedCafeInput) {
        // A result is scoped to one dequeued command/batch, not to the lifetime
        // of the streaming query. Claude continues draining its input queue
        // after recoverable execution errors, so keep this diagnostic in the
        // work log and let the already-accepted follow-up continue.
        yield* emitRuntimeWarning(
          context,
          "Claude response segment failed; an already-queued follow-up remains active.",
          {
            error: sanitizeDiagnosticLine(errorMessage ?? "Claude turn failed."),
            pendingPromptCount: context.promptLifecycleByUuid.size,
          },
        );
      } else {
        yield* emitRuntimeError(context, errorMessage ?? "Claude turn failed.");
      }
    }

    if (status === "completed" && !terminalAccessFailure) {
      // A successful turn proves the stored credentials work again (e.g.
      // after the user re-ran /login), so clear any needs-login provider
      // state derived from an earlier 401.
      yield* notifyAuthStatusChanged(false);
    }

    if (!terminalAccessFailure && hasQueuedCafeInput) {
      // Claude's stream-json queue emits a result for the response segment that
      // just finished, then promotes the next queued SDKUserMessage without
      // ending the process. This remains true for recoverable execution-error
      // results. Preserve the same user-facing lifecycle Cafe uses for a Codex
      // steer: one canonical turn stays active while the provider reaches a
      // safe boundary and incorporates the follow-up. Finalize only segment-
      // local stream/tool state here; a later result (or the terminal lifecycle
      // frames of a coalesced batch) closes the canonical turn.
      yield* finalizeTurnSegment(context, status, message);
      context.deferredTurnResult = {
        status,
        result: message,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      };
      yield* Effect.logInfo("claude.followUp.resultBoundaryDeferred", {
        threadId: context.session.threadId,
        providerInstanceId: boundInstanceId,
        completedPromptUuid: completedPromptUuid ?? "",
        pendingPromptCount: context.promptLifecycleByUuid.size,
        messageLifecycleAdvertised: context.capabilities.has("msg_lifecycle_v1"),
      });
      return;
    }

    context.deferredTurnResult = undefined;
    yield* completeTurn(context, status, errorMessage, message);
    if (terminalAccessFailure) {
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
        interruptStreamFiber: false,
      });
    }
  });

  const handleSystemMessage = Effect.fn("handleSystemMessage")(function* (
    context: ClaudeSessionContext,
    sdkMessage: SDKMessage,
  ) {
    const message = sdkMessage as ClaudeSdkMessageWithForwardCompatibleSystem;
    if (message.type !== "system") {
      return;
    }
    if (
      (message.subtype === "init" || message.subtype === "status") &&
      isClaudePermissionMode(message.permissionMode)
    ) {
      context.currentPermissionMode = message.permissionMode;
      context.nativePermissionModeRevision += 1;
    }

    // Claude's resume scan closes transcribed tasks without starting a turn.
    const unfinishedAtResume = isClaudeUnfinishedTaskAtResume(sdkMessage);
    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState && !unfinishedAtResume
        ? { turnId: asCanonicalTurnId(context.turnState.turnId) }
        : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(sdkMessage),
        messageType: `${message.type}:${message.subtype}`,
        payload: message,
      },
    };

    const rawSystemSubtype = sdkMessageSubtype(message);
    if (rawSystemSubtype === "post_turn_summary") {
      // Claude Code 2.1.198 emits an AI-written end-of-turn status summary
      // (status_category / status_detail / needs_action) that the published
      // Agent SDK subtype union does not include yet, so the typed switch
      // below cannot match it. Promote the human-readable text to a work-log
      // progress row; the full payload stays available via the raw native
      // event instead of surfacing an unhandled-subtype warning.
      const record = message as unknown as Record<string, unknown>;
      const statusDetail = trimmedStringValue(record.status_detail);
      const needsAction = trimmedStringValue(record.needs_action);
      const summary =
        statusDetail && needsAction && needsAction !== statusDetail
          ? `${statusDetail} — ${needsAction}`
          : (statusDetail ?? needsAction);
      if (summary) {
        yield* offerRuntimeEvent({
          ...base,
          type: "tool.progress",
          payload: {
            summary,
          },
        });
      }
      return;
    }
    if (rawSystemSubtype === "task_summary") {
      // Claude Code 2.1.198 forwards subagent task summaries as
      // system:task_summary with `detail` holding either the summary text or a
      // structured record. Same treatment as post_turn_summary: surface
      // readable text without a generic unhandled-subtype warning.
      const record = message as unknown as Record<string, unknown>;
      const detailRecord = recordValue(record.detail);
      const summary =
        trimmedStringValue(record.detail) ??
        trimmedStringValue(detailRecord?.summary) ??
        trimmedStringValue(detailRecord?.detail) ??
        trimmedStringValue(detailRecord?.text) ??
        trimmedStringValue(detailRecord?.description);
      if (summary) {
        yield* offerRuntimeEvent({
          ...base,
          type: "tool.progress",
          payload: {
            summary,
          },
        });
      }
      return;
    }

    switch (message.subtype) {
      case "session_writes_lost":
        yield* emitRuntimeWarning(
          context,
          "Claude could not save session data because the disk is full or its quota is used up. Free disk space before resuming.",
          { subtype: "session_writes_lost" },
        );
        return;
      case "api_retry":
        if (isClaudeAuthFailureSystemMessage(message)) {
          context.terminalAccessError = "authentication_failed";
          yield* notifyAuthStatusChanged(true);
          yield* offerRuntimeEvent({
            ...base,
            type: "runtime.warning",
            payload: {
              message:
                "Claude authentication retry failed with 401; Cafe will retire this session if Claude reports the turn as failed.",
              detail: {
                apiErrorStatus: 401,
                error: "authentication_failed",
                attempt: (message as Record<string, unknown>).attempt,
                maxRetries: (message as Record<string, unknown>).max_retries,
                retryDelayMs: (message as Record<string, unknown>).retry_delay_ms,
              },
            },
          });
          return;
        }
        yield* emitRuntimeWarning(context, "Claude reported an API retry.", message, {
          source: "claude.sdk.message",
          method: "claude/system/api_retry",
          payload: message,
        });
        return;
      case "init":
        configureClaudeUsageVersion(context.usageAccounting, message.claude_code_version);
        context.capabilities.clear();
        for (const capability of message.capabilities ?? []) {
          if (typeof capability === "string" && capability.length > 0) {
            context.capabilities.add(capability);
          }
        }
        yield* reportClaudeFastModeStatus(context, message);
        yield* offerRuntimeEvent({
          ...base,
          type: "session.configured",
          payload: {
            config: message as Record<string, unknown>,
          },
        });
        return;
      case "status": {
        // Agent SDK 0.3.317 reports a compaction outcome on the status message
        // (`compact_result: "success" | "failed"`). Record it for a pending
        // context-window recovery; a failure always overrides a success.
        const recovery = context.turnState?.contextRecovery;
        const compactResult = (message as Record<string, unknown>).compact_result;
        if (recovery !== undefined && recovery.stage === "compacting") {
          if (compactResult === "failed") {
            recovery.compactOutcome = "failed";
          } else if (compactResult === "success" && recovery.compactOutcome === undefined) {
            recovery.compactOutcome = "success";
          }
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state: message.status === "compacting" ? "waiting" : "running",
            reason: `status:${message.status ?? "active"}`,
            detail: message,
          },
        });
        return;
      }
      case "compact_boundary": {
        // A compact boundary means the transcript was actually compacted.
        const recovery = context.turnState?.contextRecovery;
        if (
          recovery !== undefined &&
          recovery.stage === "compacting" &&
          recovery.compactOutcome === undefined
        ) {
          recovery.compactOutcome = "success";
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "thread.state.changed",
          payload: {
            state: "compacted",
            detail: message,
          },
        });
        return;
      }
      case "thinking_tokens":
        // Claude Agent SDK 0.3.153 added this system subtype as live,
        // approximate progress telemetry digested from redacted thinking
        // deltas. It is explicitly not authoritative billed token usage, so
        // Cafe records the raw native event but does not project a work-log
        // warning or context-window update from it.
        return;
      case "commands_changed":
        // Claude Agent SDK 0.3.191 and later emit this when slash-command metadata
        // changes. Cafe does not currently render Claude slash commands from
        // the SDK stream; provider capabilities are refreshed through the
        // settings/status path instead, while the raw native event remains
        // available for diagnostics.
        return;
      case "background_tasks_changed":
        // This is a level-set signal rather than a start/completion edge: the
        // payload replaces the CLI process' current background-task set. Cafe
        // does not own a separate background-task panel, so promote only live
        // task descriptions into task.progress rows and let task_updated /
        // task_notification carry terminal status when Claude emits it.
        context.backgroundTaskIds.clear();
        const tasks = Array.isArray((message as Record<string, unknown>).tasks)
          ? (message as { readonly tasks: ReadonlyArray<unknown> }).tasks
          : [];
        for (const task of tasks) {
          const taskRecord = recordValue(task);
          if (!taskRecord) {
            continue;
          }
          const taskId = trimmedStringValue(taskRecord.task_id);
          if (!taskId) {
            continue;
          }
          const description = trimmedStringValue(taskRecord.description) ?? "Background task";
          const taskType = trimmedStringValue(taskRecord.task_type);
          context.backgroundTaskIds.add(taskId);
          yield* offerRuntimeEvent({
            ...base,
            type: "task.progress",
            payload: {
              taskId: RuntimeTaskId.make(taskId),
              description,
              ...(taskType ? { summary: `${taskType} background task is running.` } : {}),
            },
          });
        }
        return;
      case "memory_recall":
        // Memory recall is a transcript adornment from Claude's own memory
        // layer. Cafe preserves the raw event but should not leak local memory
        // file paths or synthesis content into generic work-log warnings.
        return;
      case "elicitation_complete":
        // Completion of an MCP elicitation handshake is control-plane
        // bookkeeping. The actual answer/result flows through the SDK's
        // canonical tool/user messages.
        return;
      case "local_command_output": {
        const record = message as Record<string, unknown>;
        const content = trimmedStringValue(record.content);
        if (!content) {
          return;
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "item.completed",
          itemId: asRuntimeItemId(`claude-local-command-${message.uuid}`),
          payload: {
            itemType: "assistant_message",
            status: "completed",
            title: "Claude command output",
            detail: content,
          },
        });
        return;
      }
      case "informational": {
        if (message.level === "warning" || message.prevent_continuation === true) {
          yield* emitRuntimeWarning(context, message.content, {
            subtype: message.subtype,
            level: message.level,
            ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
            ...(message.prevent_continuation !== undefined
              ? { preventContinuation: message.prevent_continuation }
              : {}),
          });
        }
        return;
      }
      case "model_refusal_fallback":
        yield* emitRuntimeWarning(context, message.content, {
          subtype: message.subtype,
          trigger: message.trigger,
          direction: message.direction,
          scope: message.scope ?? "session",
          originalModel: message.original_model,
          fallbackModel: message.fallback_model,
          requestId: message.request_id,
          ...(message.api_refusal_category !== undefined
            ? { apiRefusalCategory: message.api_refusal_category }
            : {}),
          ...(message.api_refusal_explanation !== undefined
            ? { apiRefusalExplanation: message.api_refusal_explanation }
            : {}),
          ...(message.retracted_message_uuids !== undefined
            ? { retractedMessageUuids: message.retracted_message_uuids }
            : {}),
          ...(message.refused_user_message_uuid !== undefined
            ? { refusedUserMessageUuid: message.refused_user_message_uuid }
            : {}),
        });
        return;
      case "model_refusal_no_fallback":
        yield* emitRuntimeWarning(context, message.content, {
          subtype: message.subtype,
          originalModel: message.original_model,
          requestId: message.request_id,
          ...(message.api_refusal_category !== undefined
            ? { apiRefusalCategory: message.api_refusal_category }
            : {}),
          ...(message.api_refusal_explanation !== undefined
            ? { apiRefusalExplanation: message.api_refusal_explanation }
            : {}),
          ...(message.refused_user_message_uuid !== undefined
            ? { refusedUserMessageUuid: message.refused_user_message_uuid }
            : {}),
        });
        return;
      case "session_state_changed":
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state: runtimeStateFromClaudeSessionState(message.state),
            reason: `session_state_changed:${message.state}`,
            detail: message,
          },
        });
        return;
      case "worker_shutting_down":
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state: "waiting",
            reason: `worker_shutting_down:${message.reason}`,
            detail: message,
          },
        });
        return;
      case "notification":
        if (message.priority === "high" || message.priority === "immediate") {
          yield* emitRuntimeWarning(context, message.text, {
            subtype: message.subtype,
            key: message.key,
            priority: message.priority,
            ...(message.timeout_ms !== undefined ? { timeoutMs: message.timeout_ms } : {}),
          });
        }
        return;
      case "permission_denied":
        yield* emitRuntimeWarning(context, message.message, {
          subtype: message.subtype,
          toolName: message.tool_name,
          toolUseId: message.tool_use_id,
          ...(message.agent_id ? { agentId: message.agent_id } : {}),
          ...(message.decision_reason_type
            ? { decisionReasonType: message.decision_reason_type }
            : {}),
          ...(message.decision_reason ? { decisionReason: message.decision_reason } : {}),
        });
        return;
      case "mirror_error":
        yield* emitRuntimeWarning(context, "Claude transcript mirror dropped a batch.", {
          subtype: message.subtype,
          error: message.error,
          key: message.key,
        });
        return;
      case "plugin_install":
        if (message.status === "failed") {
          yield* emitRuntimeWarning(
            context,
            message.error ??
              `Claude plugin install failed${message.name ? `: ${message.name}` : ""}.`,
            {
              subtype: message.subtype,
              status: message.status,
              ...(message.name ? { name: message.name } : {}),
            },
          );
        }
        return;
      case "hook_started":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.started",
          payload: {
            hookId: message.hook_id,
            hookName: message.hook_name,
            hookEvent: message.hook_event,
          },
        });
        return;
      case "hook_progress":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.progress",
          payload: {
            hookId: message.hook_id,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
          },
        });
        return;
      case "hook_response":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.completed",
          payload: {
            hookId: message.hook_id,
            outcome: message.outcome,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
            ...(typeof message.exit_code === "number" ? { exitCode: message.exit_code } : {}),
          },
        });
        return;
      case "task_started":
        yield* offerRuntimeEvent({
          ...base,
          type: "task.started",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: message.description,
            ...(message.task_type ? { taskType: message.task_type } : {}),
          },
        });
        return;
      case "task_progress":
        yield* offerRuntimeEvent({
          ...base,
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: message.description,
            ...(message.summary ? { summary: message.summary } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
            ...(message.last_tool_name ? { lastToolName: message.last_tool_name } : {}),
          },
        });
        return;
      case "task_updated": {
        // Claude Code 2.1.173 started emitting task_updated as a patch-style
        // lifecycle message for the same background task ids previously
        // announced through task_started/task_progress/task_notification.
        // The SDK types can lag behind the binary, so treat the patch as
        // untrusted provider data: copy only structured fields Cafe already
        // understands, keep the complete payload only in the raw native event,
        // and avoid surfacing a runtime warning for a valid upstream subtype.
        const record = message as Record<string, unknown>;
        const patch = recordValue(record.patch) ?? {};
        const taskId = trimmedStringValue(record.task_id);
        if (!taskId) {
          yield* emitRuntimeWarning(context, "Claude task update was missing a task id.", message);
          return;
        }

        const usage = patch.usage ?? record.usage;
        const terminalStatus = claudeTaskTerminalStatus(patch.status ?? record.status);
        if (terminalStatus) {
          yield* offerRuntimeEvent({
            ...base,
            type: "task.completed",
            payload: {
              taskId: RuntimeTaskId.make(taskId),
              status: terminalStatus,
              ...(trimmedStringValue(patch.summary ?? record.summary)
                ? { summary: trimmedStringValue(patch.summary ?? record.summary) }
                : {}),
              ...(usage !== undefined ? { usage } : {}),
            },
          });
          return;
        }

        const rawStatus = trimmedStringValue(patch.status ?? record.status);
        const summary = trimmedStringValue(patch.summary ?? record.summary);
        const description =
          trimmedStringValue(patch.description ?? record.description) ??
          (rawStatus ? `Task ${rawStatus}` : "Task updated");
        yield* offerRuntimeEvent({
          ...base,
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(taskId),
            description,
            ...(summary ? { summary } : {}),
            ...(usage !== undefined ? { usage } : {}),
            ...(trimmedStringValue(patch.last_tool_name ?? record.last_tool_name)
              ? { lastToolName: trimmedStringValue(patch.last_tool_name ?? record.last_tool_name) }
              : {}),
          },
        });
        return;
      }
      case "task_notification": {
        const durationMs = message.duration_ms;
        yield* offerRuntimeEvent({
          ...base,
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            status: message.status,
            ...(unfinishedAtResume ? { reason: "unfinished_at_resume" as const } : {}),
            ...(unfinishedAtResume &&
            (message.task_type === "local_agent" || message.task_type === "local_workflow")
              ? { taskType: message.task_type }
              : {}),
            ...(typeof durationMs === "number" &&
            Number.isSafeInteger(durationMs) &&
            durationMs >= 0
              ? { durationMs }
              : {}),
            ...(message.summary ? { summary: message.summary } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
          },
        });
        return;
      }
      case "files_persisted":
        yield* offerRuntimeEvent({
          ...base,
          type: "files.persisted",
          payload: {
            files: Array.isArray(message.files)
              ? message.files.map((file: { filename: string; file_id: string }) => ({
                  filename: file.filename,
                  fileId: file.file_id,
                }))
              : [],
            ...(Array.isArray(message.failed)
              ? {
                  failed: message.failed.map((entry: { filename: string; error: string }) => ({
                    filename: entry.filename,
                    error: entry.error,
                  })),
                }
              : {}),
          },
        });
        return;
      default:
        const unknownSystemMessage = message as unknown as Record<string, unknown>;
        yield* emitRuntimeWarning(
          context,
          `Unhandled Claude system message subtype '${String(unknownSystemMessage.subtype)}'.`,
          message,
        );
        return;
    }
  });

  const handleSdkTelemetryMessage = Effect.fn("handleSdkTelemetryMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(message),
        messageType: message.type,
        payload: message,
      },
    };

    if (message.type === "tool_progress") {
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.progress",
        payload: {
          toolUseId: message.tool_use_id,
          toolName: message.tool_name,
          elapsedSeconds: message.elapsed_time_seconds,
          ...(message.task_id ? { summary: `task:${message.task_id}` } : {}),
        },
      });

      const retry = message.subagent_retry;
      if (retry) {
        // Claude 2.1.214 emits periodic heartbeat frames for silent tools and
        // attaches structured retry data when a subagent is actually being
        // retried. Heartbeats remain ephemeral liveness signals; only one row
        // per concrete retry attempt belongs in Cafe's durable work log.
        const retryKey = `${retry.agent_id}:${retry.attempt}`;
        const alreadyReported = context.turnState?.reportedSubagentRetryKeys.has(retryKey) ?? false;
        if (!alreadyReported) {
          context.turnState?.reportedSubagentRetryKeys.add(retryKey);
          const subagentType = sanitizeDiagnosticLine(message.subagent_type ?? "").slice(0, 120);
          const errorCategory = sanitizeDiagnosticLine(retry.error_category).slice(0, 120);
          const attempt = Math.max(1, Math.trunc(retry.attempt));
          const maxRetries = Math.max(attempt, Math.trunc(retry.max_retries));
          const retryDelayMs = Math.max(0, Math.trunc(retry.retry_delay_ms));
          const retryTarget = subagentType ? `${subagentType} subagent` : "Claude subagent";
          const retrySummary = `Retrying ${retryTarget}${
            errorCategory ? ` after ${errorCategory}` : ""
          } (retry ${attempt}/${maxRetries}${
            retryDelayMs > 0 ? `, ${retryDelayMs} ms delay` : ""
          }).`;

          yield* offerRuntimeEvent({
            ...base,
            type: "task.progress",
            payload: {
              taskId: RuntimeTaskId.make(message.task_id ?? retry.agent_id),
              description: retrySummary,
              summary: retrySummary,
              lastToolName: message.tool_name,
            },
          });
        }
      }
      return;
    }

    if (message.type === "tool_use_summary") {
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.summary",
        payload: {
          summary: message.summary,
          ...(message.preceding_tool_use_ids.length > 0
            ? {
                precedingToolUseIds: message.preceding_tool_use_ids,
              }
            : {}),
        },
      });
      return;
    }

    if (message.type === "auth_status") {
      yield* offerRuntimeEvent({
        ...base,
        type: "auth.status",
        payload: {
          isAuthenticating: message.isAuthenticating,
          output: message.output,
          ...(message.error ? { error: message.error } : {}),
        },
      });
      return;
    }

    if (message.type === "rate_limit_event") {
      yield* offerRuntimeEvent({
        ...base,
        type: "account.rate-limits.updated",
        payload: {
          rateLimits: message,
        },
      });
      return;
    }

    const rawMessage = message as unknown as Record<string, unknown>;
    if (rawMessage.type === "control_request_progress") {
      // Claude Agent SDK 0.3.198 added progress frames for control-channel
      // requests. The shape is intentionally loose in the published types, so
      // only promote obvious human-readable progress text; otherwise the raw
      // native event remains available through the provider log without
      // creating a generic "unhandled SDK message" warning.
      const summary =
        trimmedStringValue(rawMessage.summary) ??
        trimmedStringValue(rawMessage.message) ??
        trimmedStringValue(rawMessage.content) ??
        trimmedStringValue(rawMessage.text);
      if (summary) {
        yield* offerRuntimeEvent({
          ...base,
          type: "tool.progress",
          payload: {
            summary,
          },
        });
      }
      return;
    }

    if (rawMessage.type === "conversation_reset") {
      // Conversation resets are upstream session lifecycle state, not a turn
      // failure. Mark the thread active so the next user message can continue
      // on the fresh upstream conversation without surfacing a scary warning.
      yield* offerRuntimeEvent({
        ...base,
        type: "thread.state.changed",
        payload: {
          state: "active",
          detail: rawMessage,
        },
      });
      return;
    }

    if (rawMessage.type === "active_goal") {
      // Claude Code 2.1.198 can forward active-goal frames even though the SDK
      // declaration currently lists them only on the lower-level stdout union.
      // Cafe does not have a dedicated active-goal pane, but a concise work-log
      // progress row is useful and avoids a false unhandled-message warning.
      const goal =
        trimmedStringValue(rawMessage.goal) ??
        trimmedStringValue(rawMessage.objective) ??
        trimmedStringValue(rawMessage.title) ??
        trimmedStringValue(rawMessage.description);
      if (goal) {
        yield* offerRuntimeEvent({
          ...base,
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(
              trimmedStringValue(rawMessage.goal_id) ??
                trimmedStringValue(rawMessage.id) ??
                "claude-active-goal",
            ),
            description: "Active goal",
            summary: goal,
          },
        });
      }
      return;
    }
  });

  const handleSdkMessage = Effect.fn("handleSdkMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    yield* logNativeSdkMessage(context, message);
    yield* ensureThreadId(context, message);
    yield* recordTurnSdkMessage(context, message);

    const rawMessageType = sdkMessageType(message);
    if (rawMessageType === "conversation_reset") {
      const reset = recordValue(message);
      const id = reset?.new_conversation_id;
      const conversationId = typeof id === "string" && isUuid(id) ? id.toLowerCase() : undefined;
      if (conversationId && !context.usageAccountingResetIds.has(conversationId)) {
        if (context.usageAccountingResetIds.size >= 16_384) {
          // A bounded identity set prevents replay from creating an old epoch.
          context.usageAccountingResetOverflow = true;
        } else {
          context.usageAccountingResetIds.add(conversationId);
          context.usageAccountingConversationId = conversationId;
          context.usageAccounting = makeClaudeUsageAccounting(crypto.randomUUID());
          context.responseGenerationClock.reset();
        }
      }
    } else if (
      (message.type === "assistant" || message.type === "result") &&
      matchesClaudeAccountingConversation(context, message.session_id)
    ) {
      if (message.type === "result") context.responseGenerationClock.reset();
      if (!context.usageAccountingResetOverflow) {
        const accounting =
          message.type === "assistant"
            ? observeClaudeAssistantUsage(context.usageAccounting, message)
            : observeClaudeResultUsage(context.usageAccounting, message);
        if (accounting) {
          const stamp = yield* makeEventStamp();
          yield* offerRuntimeEvent({
            ...stamp,
            type: "thread.usage-accounting.updated",
            provider: PROVIDER,
            threadId: context.session.threadId,
            ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
            payload: accounting,
            providerRefs: {},
          });
        }
      }
    }
    if (rawMessageType === "command_lifecycle") {
      const lifecycleMessage = readClaudeCommandLifecycleMessage(message);
      if (lifecycleMessage) {
        yield* handleCommandLifecycleMessage(context, lifecycleMessage);
      } else {
        yield* emitRuntimeWarning(
          context,
          "Claude emitted a malformed command_lifecycle frame.",
          message,
        );
      }
      return;
    }
    if (
      rawMessageType === "control_request_progress" ||
      rawMessageType === "conversation_reset" ||
      rawMessageType === "active_goal"
    ) {
      yield* handleSdkTelemetryMessage(context, message);
      return;
    }

    switch (message.type) {
      case "stream_event":
        yield* handleStreamEvent(context, message);
        return;
      case "user":
        yield* handleUserMessage(context, message);
        return;
      case "assistant":
        yield* handleAssistantMessage(context, message);
        return;
      case "result":
        yield* handleResultMessage(context, message);
        return;
      case "system":
        yield* handleSystemMessage(context, message);
        return;
      case "tool_progress":
      case "tool_use_summary":
      case "auth_status":
      case "rate_limit_event":
        yield* handleSdkTelemetryMessage(context, message);
        return;
      case "prompt_suggestion":
        // Claude can predict a next user prompt after a turn when prompt
        // suggestions are enabled. Cafe has no UI for these suggestions yet,
        // so preserve the raw native event but do not surface a generic
        // provider warning.
        return;
      default:
        const unknownSdkMessage = message as unknown as Record<string, unknown>;
        yield* emitRuntimeWarning(
          context,
          `Unhandled Claude SDK message type '${String(unknownSdkMessage.type)}'.`,
          message,
        );
        return;
    }
  });

  const runSdkStream = (
    context: ClaudeSessionContext,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Stream.fromAsyncIterable(context.query, (cause) =>
      toProcessError(cause, "Claude runtime stream failed.", context.session.threadId),
    ).pipe(
      Stream.takeWhile(() => !context.stopped),
      Stream.runForEach((message) => {
        const handoff = context.nativeOutputHandoff;
        const handle = handleSdkMessage(context, message);
        return handoff
          ? Effect.acquireUseRelease(
              Effect.sync(handoff.hold),
              () => handle,
              () => Effect.sync(handoff.release),
            )
          : handle;
      }),
    );

  const handleStreamExit = Effect.fn("handleStreamExit")(function* (
    context: ClaudeSessionContext,
    exit: Exit.Exit<void, ProviderAdapterProcessError>,
  ) {
    if (context.stopped) {
      return;
    }

    if (Exit.isFailure(exit)) {
      if (isClaudeInterruptedCause(exit.cause)) {
        if (context.turnState) {
          yield* completeTurn(
            context,
            "interrupted",
            interruptionMessageFromClaudeCause(exit.cause),
          );
        }
      } else {
        const message = messageFromClaudeStreamCause(exit.cause, "Claude runtime stream failed.");
        yield* emitRuntimeError(context, message, Cause.pretty(exit.cause));
        yield* completeTurn(context, "failed", message);
      }
    } else if (context.turnState) {
      yield* completeTurn(context, "interrupted", "Claude runtime stream ended.");
    }

    yield* stopSessionInternal(context, {
      emitExitEvent: true,
    }).pipe(
      Effect.catch((cause) =>
        emitRuntimeError(context, "Failed to close Claude runtime query.", cause),
      ),
    );
  });

  const stopSessionInternal = Effect.fn("stopSessionInternal")(function* (
    context: ClaudeSessionContext,
    options?: {
      readonly emitExitEvent?: boolean;
      readonly interruptStreamFiber?: boolean;
      readonly teardown?: boolean;
      readonly publishBeforeExit?: Effect.Effect<void>;
    },
  ) {
    if (context.stopped && !context.queryClosureUncertain) return;

    context.stopped = true;
    context.queryClosureUncertain = true;

    const pendingApprovals = Array.from(context.pendingApprovals);
    for (const [, pending] of pendingApprovals) {
      yield* Deferred.succeed(pending.decision, "cancel");
    }
    const publishInterruptedWork = Effect.gen(function* () {
      for (const [requestId, pending] of pendingApprovals) {
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.resolved",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType: pending.requestType,
            decision: "cancel",
          },
          providerRefs: nativeProviderRefs(context),
        });
      }
      context.pendingApprovals.clear();
      context.promptLifecycleByUuid.clear();

      if (context.turnState) {
        yield* completeTurn(context, "interrupted", "Session stopped.");
      }
    });
    if (!boundedHandoff) yield* publishInterruptedWork;

    yield* Queue.shutdown(context.promptQueue);

    const streamFiber = context.streamFiber;
    yield* Effect.gen(function* () {
      // Query.close releases a pending SDK next(). Joining its reader first
      // can wait forever because async-generator return() queues behind next().
      yield* Effect.try({
        try: () => {
          context.query.close();
          context.disposeNativeOutput();
        },
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: context.session.threadId,
            detail: toMessage(cause, "Failed to close Claude runtime query."),
            cause,
          }),
      });
      if (
        options?.interruptStreamFiber !== false &&
        (!boundedHandoff || options?.teardown === true) &&
        streamFiber &&
        streamFiber.pollUnsafe() === undefined
      ) {
        yield* Fiber.interrupt(streamFiber).pipe(Effect.interruptible);
      }
      if (context.streamFiber === streamFiber) context.streamFiber = undefined;
      context.queryClosureUncertain = false;
    }).pipe(
      Effect.timeoutOrElse({
        duration: 10_000,
        orElse: () =>
          Effect.fail(
            new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId: context.session.threadId,
              detail:
                "Claude session closure is not confirmed. Stop the session again before starting another session.",
            }),
          ),
      }),
    );

    const publishClose = Effect.gen(function* () {
      if (boundedHandoff && options?.teardown !== true) {
        if (options?.interruptStreamFiber !== false && streamFiber) {
          yield* Fiber.await(streamFiber);
        }
        yield* publishInterruptedWork;
      }
      if (options?.publishBeforeExit) yield* options.publishBeforeExit;
      const updatedAt = yield* nowIso;
      context.session = {
        ...context.session,
        status: "closed",
        activeTurnId: undefined,
        updatedAt,
      };

      if (options?.emitExitEvent !== false) {
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "session.exited",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          payload: {
            reason: "Session stopped",
            exitKind: "graceful",
          },
          providerRefs: {},
        });
      }

      if (sessions.get(context.session.threadId) === context) {
        sessions.delete(context.session.threadId);
      }
    });
    if (boundedHandoff && options?.emitExitEvent !== false) {
      // Keep the closed generation registered until its ordered tail drains.
      // Native close is already confirmed and never waits for the journal.
      yield* Effect.forkIn(publishClose, adapterScope);
    } else {
      yield* publishClose;
    }
  });

  const requireSession = (
    threadId: ThreadId,
  ): Effect.Effect<ClaudeSessionContext, ProviderAdapterError> => {
    const context = sessions.get(threadId);
    if (!context) {
      return Effect.fail(
        new ProviderAdapterSessionNotFoundError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    if (context.stopped || context.session.status === "closed") {
      return Effect.fail(
        new ProviderAdapterSessionClosedError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    return Effect.succeed(context);
  };

  const startSession: (
    input: ProviderSessionStartInput,
    replaceIdleContext?: ClaudeSessionContext,
  ) => ReturnType<ClaudeAdapterShape["startSession"]> = Effect.fn("startSession")(
    function* (input, replaceIdleContext) {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }

      const customInstructions = composeNativeCustomInstructions(
        yield* readSystemPromptFileForInjection(serverConfig.systemPromptPath).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(
            () =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: input.threadId,
                detail: "Unable to read custom instructions.",
              }),
          ),
        ),
      );
      const existingContext = sessions.get(input.threadId);
      if (boundedHandoff && existingContext?.stopped && !existingContext.queryClosureUncertain) {
        return yield* new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: input.threadId,
          detail: "The previous Claude session still has events waiting to be saved.",
        });
      }
      const admission =
        replaceIdleContext === undefined ? undefined : pendingTurnStarts.get(input.threadId);
      if (replaceIdleContext !== undefined) {
        if (
          existingContext !== replaceIdleContext ||
          replaceIdleContext.stopped ||
          replaceIdleContext.hasSubmittedUserPrompt ||
          replaceIdleContext.turnState !== undefined
        ) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/setPermissionMode",
            detail: "Claude session changed before the permission mode could be applied.",
          });
        }
        const closingQuery = yield* Deferred.make<void>();
        if (admission !== undefined) admission.closingQuery = closingQuery;
        yield* stopSessionInternal(replaceIdleContext, { emitExitEvent: false }).pipe(
          Effect.ensuring(Deferred.succeed(closingQuery, undefined)),
        );
      } else if (existingContext) {
        yield* Effect.logWarning("claude.session.replacing", {
          threadId: input.threadId,
          existingSessionStatus: existingContext.session.status,
          reason: "startSession called with existing active session",
        });
        yield* stopSessionInternal(existingContext, {
          emitExitEvent: false,
        });
      }

      const startedAt = yield* nowIso;
      const resumeState = readClaudeResumeState(input.resumeCursor);
      let durableResumeState = isDurableClaudeResumeState(resumeState) ? resumeState : undefined;
      const threadId = input.threadId;

      const runtimeContext = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(runtimeContext);
      const runPromise = Effect.runPromiseWith(runtimeContext);

      const promptQueue = yield* Queue.unbounded<PromptQueueItem>();
      const prompt = Stream.fromQueue(promptQueue).pipe(
        Stream.filter((item) => item.type === "message"),
        Stream.map((item) => item.message),
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
        ),
        Stream.toAsyncIterable,
      );

      const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
      const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
      const inFlightTools = new Map<string, ToolInFlight>();

      const contextRef = yield* Ref.make<ClaudeSessionContext | undefined>(undefined);

      /**
       * Handle AskUserQuestion tool calls by emitting a `user-input.requested`
       * runtime event and waiting for the user to respond via `respondToUserInput`.
       */
      const handleAskUserQuestion = Effect.fn("handleAskUserQuestion")(function* (
        context: ClaudeSessionContext,
        toolInput: Record<string, unknown>,
        callbackOptions: {
          readonly signal: AbortSignal;
          readonly toolUseID?: string;
        },
      ) {
        if (callbackOptions.signal.aborted) {
          return {
            behavior: "deny",
            message: "User cancelled tool execution.",
          } satisfies PermissionResult;
        }
        const requestId = ApprovalRequestId.make(yield* Random.nextUUIDv4);

        // Parse questions from the SDK's AskUserQuestion input.
        // `id` MUST equal the full question text — Claude SDK >= 2.1.121 looks
        // up answers by question text in `mapToolResultToToolResultBlockParam`,
        // so the key the UI uses to keep its draft answer must match the SDK's
        // expected lookup key. See https://github.com/pingdotgg/t3code/issues/2388
        const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
        const questions: Array<UserInputQuestion> = rawQuestions.map(
          (q: Record<string, unknown>, idx: number) => ({
            id: typeof q.question === "string" && q.question.length > 0 ? q.question : `q-${idx}`,
            header: typeof q.header === "string" ? q.header : `Question ${idx + 1}`,
            question: typeof q.question === "string" ? q.question : "",
            options: Array.isArray(q.options)
              ? q.options.map((opt: Record<string, unknown>) => ({
                  label: typeof opt.label === "string" ? opt.label : "",
                  description: typeof opt.description === "string" ? opt.description : "",
                }))
              : [],
            multiSelect: typeof q.multiSelect === "boolean" ? q.multiSelect : false,
          }),
        );

        const answersDeferred = yield* Deferred.make<ProviderUserInputAnswers>();
        let aborted = false;
        const pendingInput: PendingUserInput = {
          questions,
          answers: answersDeferred,
        };

        // Emit user-input.requested so the UI can present the questions.
        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.requested",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { questions },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/AskUserQuestion",
            payload: {
              toolName: "AskUserQuestion",
              input: toolInput,
            },
          },
        });

        pendingUserInputs.set(requestId, pendingInput);

        // Handle abort (e.g. turn interrupted while waiting for user input).
        const onAbort = () => {
          if (!pendingUserInputs.has(requestId)) {
            return;
          }
          aborted = true;
          pendingUserInputs.delete(requestId);
          runFork(Deferred.succeed(answersDeferred, {} as ProviderUserInputAnswers));
        };
        callbackOptions.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        if (callbackOptions.signal.aborted) onAbort();

        // Block until the user provides answers.
        const answers = yield* Deferred.await(answersDeferred).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              callbackOptions.signal.removeEventListener("abort", onAbort);
              pendingUserInputs.delete(requestId);
            }),
          ),
        );

        // Emit user-input.resolved so the UI knows the interaction completed.
        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { answers },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/AskUserQuestion/resolved",
            payload: { answers },
          },
        });

        if (aborted) {
          return {
            behavior: "deny",
            message: "User cancelled tool execution.",
          } satisfies PermissionResult;
        }

        // Return the answers to the SDK in the expected format:
        // { questions: [...], answers: { questionText: selectedLabel } }
        return {
          behavior: "allow",
          updatedInput: {
            questions: toolInput.questions,
            answers,
          },
        } satisfies PermissionResult;
      });

      const canUseToolEffect = Effect.fn("canUseTool")(function* (
        toolName: Parameters<CanUseTool>[0],
        toolInput: Parameters<CanUseTool>[1],
        callbackOptions: Parameters<CanUseTool>[2],
      ) {
        const context = yield* Ref.get(contextRef);
        if (!context) {
          return {
            behavior: "deny",
            message: "Claude session context is unavailable.",
          } satisfies PermissionResult;
        }

        // Handle AskUserQuestion: surface clarifying questions to the
        // user via the user-input runtime event channel, regardless of
        // runtime mode (plan mode relies on this heavily).
        if (toolName === "AskUserQuestion") {
          return yield* handleAskUserQuestion(context, toolInput, callbackOptions);
        }

        if (toolName === "ExitPlanMode") {
          const planMarkdown = extractExitPlanModePlan(toolInput);
          if (planMarkdown) {
            yield* emitProposedPlanCompleted(context, {
              planMarkdown,
              toolUseId: callbackOptions.toolUseID,
              rawSource: "claude.sdk.permission",
              rawMethod: "canUseTool/ExitPlanMode",
              rawPayload: {
                toolName,
                input: toolInput,
              },
            });
          }

          return {
            behavior: "deny",
            message:
              "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
          } satisfies PermissionResult;
        }

        const matchedAskRule = callbackOptions.matchedAskRule !== undefined;
        // Agent SDK 0.3.215 marks prompts forced by a user-configured
        // permissions.ask rule. That explicit rule is more specific than
        // Cafe's broad full-access mode, so it must still reach a human instead
        // of being silently auto-approved. Do not persist ruleContent here: it
        // can contain sensitive project policy and is not needed to honor the
        // upstream decision.
        // Claude Code 2.1.304 adds mod tool.check asks with decider: "person".
        // SDK 0.3.308 has no public callback field that identifies those asks.
        // Upstream applies bypassPermissions before invoking this callback;
        // any remaining ask must reach the user, even in Bypass mode. Applying
        // a second blanket allow here would defeat plugin-required consent.
        // Auto-mode classifier fallbacks follow the same human approval path.

        if (callbackOptions.signal.aborted) {
          return {
            behavior: "deny",
            message: "User cancelled tool execution.",
          } satisfies PermissionResult;
        }

        const requestId = ApprovalRequestId.make(yield* Random.nextUUIDv4);
        const requestType = classifyRequestType(toolName);
        const toolDetail = summarizeToolRequest(toolName, toolInput);
        const detail = matchedAskRule
          ? toolDetail
            ? `Permission rule requires confirmation. ${toolDetail}`
            : "Permission rule requires confirmation."
          : toolDetail;
        const decisionDeferred = yield* Deferred.make<ProviderApprovalDecision>();
        const sessionPermissionUpdates = sessionPermissionUpdatesFor(toolName, callbackOptions);
        const pendingApproval: PendingApproval = {
          requestType,
          detail,
          decision: decisionDeferred,
          ...(sessionPermissionUpdates ? { sessionPermissionUpdates } : {}),
        };

        const requestedStamp = yield* makeEventStamp();
        const onAbort = () => {
          if (!pendingApprovals.has(requestId)) {
            return;
          }
          pendingApprovals.delete(requestId);
          runFork(Deferred.succeed(decisionDeferred, "cancel"));
        };
        pendingApprovals.set(requestId, pendingApproval);
        callbackOptions.signal.addEventListener("abort", onAbort, { once: true });
        // The signal may have fired while the request was being prepared.
        if (callbackOptions.signal.aborted) onAbort();

        const decision = yield* offerRuntimeEvent({
          type: "request.opened",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            detail,
            supportsSessionApproval: sessionPermissionUpdates !== undefined,
            args: {
              toolName,
              input: toolInput,
              ...(callbackOptions.toolUseID ? { toolUseId: callbackOptions.toolUseID } : {}),
              ...(matchedAskRule ? { matchedAskRule: true } : {}),
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/request",
            payload: {
              toolName,
              input: toolInput,
              ...(matchedAskRule ? { matchedAskRule: true } : {}),
            },
          },
        }).pipe(
          Effect.andThen(Deferred.await(decisionDeferred)),
          Effect.ensuring(
            Effect.sync(() => {
              callbackOptions.signal.removeEventListener("abort", onAbort);
              pendingApprovals.delete(requestId);
            }),
          ),
        );

        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            decision,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/decision",
            payload: {
              decision,
            },
          },
        });

        if (decision === "accept" || decision === "acceptForSession") {
          return {
            behavior: "allow",
            updatedInput: toolInput,
            ...(decision === "acceptForSession" && pendingApproval.sessionPermissionUpdates
              ? {
                  updatedPermissions: pendingApproval.sessionPermissionUpdates,
                }
              : {}),
          } satisfies PermissionResult;
        }

        return {
          behavior: "deny",
          message:
            decision === "cancel"
              ? "User cancelled tool execution."
              : "User declined tool execution.",
        } satisfies PermissionResult;
      });

      const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
        runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

      const claudeBinaryPath = claudeSettings.binaryPath;
      const extraArgs = parseCliArgs(claudeSettings.launchArgs).flags;
      const modelSelection =
        input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
      const { apiModelId, selectedContextWindowTokens, effectiveEffort, settings } =
        resolveClaudeModelSessionOptions(modelSelection);
      // Claude Fast mode bills extra usage, so the selection is honored only
      // when this instance's `allowPaidUsage` provider setting is on (default
      // off). A blocked selection sends an explicit `fastMode: false` instead
      // of omitting the key so the native Claude Code default can never route
      // a Club session onto a paid tier behind the operator's back.
      const fastModeRequested = settings.fastMode === true;
      const fastMode = fastModeRequested && claudeSettings.allowPaidUsage;
      if (fastModeRequested && !fastMode) {
        yield* Effect.logInfo("claude.fastMode/paidUsageBlocked", {
          threadId: input.threadId,
          requestedFastMode: true,
          effectiveFastMode: false,
          reason: "provider_setting_allowPaidUsage_off",
        });
      }
      const sessionSettings = fastMode ? settings : { ...settings, fastMode: false };
      const permissionMode = runtimeModeToClaudePermissionMode(input.runtimeMode);
      const initialPermissionMode = resolveClaudePermissionMode({
        interactionMode: input.interactionMode,
        basePermissionMode: permissionMode,
      });
      const claudeAdditionalDirectories = [
        ...(input.cwd ? [input.cwd] : []),
        ...(input.additionalDirectories ?? []),
      ].filter((directory, index, directories) => directories.indexOf(directory) === index);

      const initialResumeSessionId = durableResumeState?.resume;
      let resumeArtifactStatus =
        initialResumeSessionId === undefined
          ? undefined
          : yield* ensureClaudeResumeArtifactsForCwd({
              fileSystem,
              path,
              env: claudeEnvironment,
              cwd: input.cwd,
              resumeSessionId: initialResumeSessionId,
            });
      if (resumeArtifactStatus?.checked === true && !resumeArtifactStatus.sessionFileExists) {
        const repairedResumeSessionId = yield* findClaudeSessionIdByMessageUuid({
          fileSystem,
          path,
          projectDirectory: resumeArtifactStatus.targetProjectDirectory,
          messageUuid: durableResumeState?.resumeSessionAt,
        });

        if (repairedResumeSessionId !== undefined && durableResumeState !== undefined) {
          // `resumeSessionAt` is an explicit Claude Agent SDK checkpoint. It is
          // not needed for normal Claude CLI-style follow-ups and can make
          // current Claude Code reject otherwise valid sessions when Cafe has a
          // stale resume id. Repair from the transcript that actually contains
          // the stored assistant message, then resume by session id only.
          yield* Effect.logWarning("claude.resume.cursor.repaired-missing-session", {
            threadId,
            staleResumeSessionId: initialResumeSessionId,
            repairedResumeSessionId,
            resumeSessionAt: durableResumeState?.resumeSessionAt ?? "",
            cwd: input.cwd ?? "",
            targetProjectDirectory: resumeArtifactStatus.targetProjectDirectory,
          });
          const { resumeSessionAt: _ignoredResumeSessionAt, ...resumeStateWithoutCheckpoint } =
            durableResumeState;
          durableResumeState = {
            ...resumeStateWithoutCheckpoint,
            resume: repairedResumeSessionId,
          };
          resumeArtifactStatus = yield* ensureClaudeResumeArtifactsForCwd({
            fileSystem,
            path,
            env: claudeEnvironment,
            cwd: input.cwd,
            resumeSessionId: repairedResumeSessionId,
          });
        }
      }

      if (resumeArtifactStatus?.checked === true && !resumeArtifactStatus.sessionFileExists) {
        // Claude's sessions guide documents resume as loading the local
        // transcript under ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl.
        // Passing a durable Cafe cursor whose transcript file is absent makes
        // current Claude Code fail before the model turn starts. Drop that
        // stale cursor and start a fresh upstream session; the user's prompt is
        // still sent once, but without a doomed `--resume`.
        yield* Effect.logWarning("claude.resume.cursor.dropped-missing-transcript", {
          threadId,
          resumeSessionId: initialResumeSessionId,
          cwd: input.cwd ?? "",
          targetSessionFile: resumeArtifactStatus.targetSessionFile,
        });
        durableResumeState = undefined;
      }

      const existingResumeSessionId = durableResumeState?.resume;
      const resumeBaseTurnCount = durableResumeState?.turnCount ?? 0;
      // Capture the exact numeric offset before query() can restore history.
      // An unsafe or unavailable offset degrades only accounting enrichment.
      const { cwd } = input;
      const launchArgsMayRestoreHistory = [
        "continue",
        "resume",
        "resume-session-at",
        "session-id",
        "fork-session",
        "from-pr",
      ].some((flag) => Object.hasOwn(extraArgs, flag));
      let resumeUsageBaseline: ClaudeUsageBaseline | undefined;
      if (existingResumeSessionId && cwd && !launchArgsMayRestoreHistory) {
        resumeUsageBaseline = yield* Effect.promise((signal) =>
          readClaudeUsageBaseline({
            configDirectory: resolveClaudeConfigDirectory(path, claudeEnvironment),
            projectKey:
              claudeEnvironment.CLAUDE_CODE_PROJECT_DIR_NAME?.trim() ||
              claudeProjectDirectoryName(path, cwd),
            sessionId: existingResumeSessionId,
            signal,
          }),
        ).pipe(
          Effect.timeoutOrElse({
            duration: 1_000,
            orElse: () => Effect.succeed<ClaudeUsageBaseline>({ status: "unavailable" }),
          }),
        );
      } else if (existingResumeSessionId || launchArgsMayRestoreHistory) {
        resumeUsageBaseline = { status: "unavailable" };
      }

      const agentBrowserMcp = yield* Effect.promise(() =>
        getAgentBrowserBridge().mcpConfig({
          threadId,
          providerInstanceId: boundInstanceId,
        }),
      );
      // Bounded work-log budget for stderr: the complete stream still reaches
      // the native provider log, but a copied output dump must not become
      // thousands of durable runtime.warning activities.
      const stderrWarningBudget = makeStderrWarningBudgetState(Date.now());
      let emittingStderr = false;
      const handleClaudeStderr = (data: string) => {
        if (boundedHandoff && emittingStderr) return;
        const candidateLines = splitClaudeStderrLines(data);
        if (candidateLines.length === 0) {
          return;
        }
        const budgeted = applyStderrWarningBudget(stderrWarningBudget, Date.now(), candidateLines);
        const lines = budgeted.messages;
        if (lines.length === 0) {
          return;
        }
        emittingStderr = true;
        runFork(
          Effect.gen(function* () {
            const context = yield* Ref.get(contextRef);
            if (!context) {
              yield* Effect.logWarning("claude.stderr.before-context", {
                lines,
              });
              return;
            }
            if (budgeted.suppressedCount > 0) {
              yield* Effect.logDebug("claude.stderr.budget.suppressed", {
                threadId: context.session.threadId,
                suppressedCount: budgeted.suppressedCount,
              });
            }
            for (const line of lines) {
              yield* emitClaudeProcessStderr(context, line);
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("claude.stderr.emit-failed", {
                lines,
                cause: Cause.pretty(cause),
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                emittingStderr = false;
              }),
            ),
          ),
        );
      };
      const stdoutHandoff = boundedHandoff ? makeClaudeStdoutBackpressure() : undefined;
      let disposeNativeOutput = () => {};
      const spawnClaudeCodeProcess = (spawnOptions: ClaudeSpawnOptions): ClaudeSpawnedProcess => {
        const child = spawnProviderProcessAtLowerPriority({
          command: spawnOptions.command,
          args: spawnOptions.args,
          ...(spawnOptions.cwd ? { cwd: spawnOptions.cwd } : {}),
          env: spawnOptions.env,
          signal: spawnOptions.signal,
          onStderr: handleClaudeStderr,
          onPriorityResult: (result) => {
            if (result.adjusted) return;
            runFork(
              Effect.logWarning("provider.process.priority.unavailable", {
                provider: PROVIDER,
                pid: result.pid,
                priority: result.priority,
                error: result.error ?? "Unknown operating system error.",
              }),
            );
          },
        });
        if (!stdoutHandoff) return child;
        const stdout = stdoutHandoff.gate(child.stdout);
        disposeNativeOutput = () => {
          stdout.destroy();
        };
        return {
          stdin: child.stdin,
          stdout,
          get killed() {
            return child.killed;
          },
          get exitCode() {
            return child.exitCode;
          },
          get signalCode() {
            return child.signalCode;
          },
          kill: child.kill.bind(child),
          on: child.on.bind(child),
          once: child.once.bind(child),
          off: child.off.bind(child),
        };
      };
      const promptAppend = [
        ...(claudeSettings.ultraCaching ? [CLAUDE_ULTRA_CACHING_APPEND_PROMPT] : []),
        ...(customInstructions !== undefined ? [customInstructions] : []),
      ].join("\n\n");
      const queryOptions: ClaudeQueryOptions = {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(apiModelId ? { model: apiModelId } : {}),
        pathToClaudeCodeExecutable: claudeBinaryPath,
        systemPrompt: claudeSettings.ultraCaching
          ? {
              type: "preset",
              preset: "claude_code",
              excludeDynamicSections: true,
              append: promptAppend,
            }
          : {
              type: "preset",
              preset: "claude_code",
              ...(promptAppend ? { append: promptAppend } : {}),
            },
        settingSources: [...CLAUDE_SETTING_SOURCES],
        // SDK 0.3.327 sends MCP headers over stdin with this option. Keep the
        // browser capability off process arguments; older CLIs fail closed.
        mcpServersDelivery: "initialize",
        mcpServers: {
          club_browser: {
            type: "http",
            url: agentBrowserMcp.url,
            headers: {
              Authorization: agentBrowserMcp.authorization,
              "X-Cafe-Browser-Thread": agentBrowserMcp.threadId,
              "X-Cafe-Browser-Provider": agentBrowserMcp.providerInstanceId,
            },
          },
        },
        // The SDK type can lag the CLI here: current Claude Code exposes
        // `xhigh`, but older published Agent SDK unions may not include it yet.
        ...(effectiveEffort
          ? {
              effort: effectiveEffort as unknown as NonNullable<ClaudeQueryOptions["effort"]>,
            }
          : {}),
        // Claude's Agent SDK supports setting the session permission mode at
        // query creation, and reserves setPermissionMode() for changing an
        // already-active streaming session. Starting a plan-mode first turn
        // here avoids a pre-prompt control request that current Claude Code
        // rejects because no transcript message exists yet.
        ...(initialPermissionMode ? { permissionMode: initialPermissionMode } : {}),
        ...(permissionMode === "bypassPermissions"
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        settings: {
          ...sessionSettings,
          ...(selectedContextWindowTokens !== undefined
            ? {
                env: {
                  CLAUDE_CODE_DISABLE_1M_CONTEXT:
                    selectedContextWindowTokens <= 200_000 ? "1" : "0",
                },
              }
            : {}),
        },
        ...(existingResumeSessionId ? { resume: existingResumeSessionId } : {}),
        // Let upstream Claude Code allocate fresh session IDs. The Agent SDK
        // documents `sessionId` as an optional override whose default is an
        // auto-generated UUID, and its sessions guide recommends capturing the
        // durable ID from the init/result SDK messages before later passing it
        // back through `resume`. With Cafe's long-lived AsyncIterable prompt
        // queue, preassigning a fresh `--session-id` can make current Claude
        // Code validate the ID before a transcript exists and fail the turn
        // with "No conversation found with session ID". We therefore only
        // send upstream resume coordinates after a real persisted Claude
        // transcript has produced a session_id.
        includePartialMessages: true,
        // Upstream documents this as the CLI-supported way to receive
        // periodic AI-written summaries for long-running subagents. Without it,
        // Claude can be doing real background work while Cafe only sees sparse
        // task/tool lifecycle frames, which makes long turns look silent.
        agentProgressSummaries: true,
        canUseTool,
        // Club owns the spawn so the provider runtime starts below normal
        // priority. The same stderr callback remains attached to the custom
        // process because the SDK only wires it for its default spawner.
        spawnClaudeCodeProcess,
        stderr: handleClaudeStderr,
        env: {
          ...claudeEnvironment,
          ...(selectedContextWindowTokens !== undefined
            ? { CLAUDE_CODE_DISABLE_1M_CONTEXT: selectedContextWindowTokens <= 200_000 ? "1" : "0" }
            : {}),
        },
        ...(claudeAdditionalDirectories.length > 0
          ? { additionalDirectories: [...claudeAdditionalDirectories] }
          : {}),
        ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
      };

      yield* Effect.annotateCurrentSpan({
        "provider.kind": PROVIDER,
        "provider.thread_id": threadId,
        "provider.runtime_mode": input.runtimeMode,
        "claude.resume.source":
          existingResumeSessionId !== undefined ? "resume-session" : "fresh-session",
        "claude.resume.dropped_missing_transcript":
          initialResumeSessionId !== undefined && existingResumeSessionId === undefined,
        "claude.resume.thread_id": durableResumeState?.threadId ?? "",
        "claude.resume.session_id": existingResumeSessionId ?? initialResumeSessionId ?? "",
        "claude.resume.session_at_ignored": durableResumeState?.resumeSessionAt ?? "",
        "claude.resume.turn_count": durableResumeState?.turnCount ?? -1,
        "claude.resume.target_session_file":
          resumeArtifactStatus?.checked === true ? resumeArtifactStatus.targetSessionFile : "",
        "claude.query.cwd": input.cwd ?? "",
        "claude.query.model": apiModelId ?? "",
        "claude.query.effort": effectiveEffort ?? "",
        "claude.query.permission_mode": initialPermissionMode ?? "",
        "claude.query.base_permission_mode": permissionMode ?? "",
        "claude.query.allow_dangerously_skip_permissions": permissionMode === "bypassPermissions",
        "claude.query.resume": existingResumeSessionId ?? "",
        "claude.query.resume_session_at": "",
        "claude.query.session_id": "",
        "claude.query.include_partial_messages": true,
        "claude.query.agent_progress_summaries": true,
        "claude.query.additional_directories": claudeAdditionalDirectories,
        "claude.query.setting_sources": [...CLAUDE_SETTING_SOURCES],
        "claude.query.settings_json": encodeJsonStringForDiagnostics(settings) ?? "",
        "claude.query.extra_args_json": encodeJsonStringForDiagnostics(extraArgs) ?? "",
        "claude.query.path_to_executable": claudeBinaryPath,
      });

      if (admission?.stopped || (replaceIdleContext !== undefined && sessions.has(threadId))) {
        return yield* new ProviderAdapterSessionClosedError({ provider: PROVIDER, threadId });
      }
      const queryRuntime = yield* Effect.try({
        try: () =>
          createQuery({
            prompt,
            options: queryOptions,
          }),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: toMessage(cause, "Failed to start Claude runtime session."),
            cause,
          }),
      });

      const initialResumeCursor =
        existingResumeSessionId !== undefined
          ? {
              ...(threadId ? { threadId } : {}),
              resume: existingResumeSessionId,
              turnCount: resumeBaseTurnCount,
            }
          : undefined;
      const session: ProviderSession = {
        threadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "ready",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.additionalDirectories !== undefined
          ? { additionalDirectories: input.additionalDirectories }
          : {}),
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(threadId ? { threadId } : {}),
        ...(initialResumeCursor !== undefined ? { resumeCursor: initialResumeCursor } : {}),
        createdAt: startedAt,
        updatedAt: startedAt,
      };

      const context: ClaudeSessionContext = {
        session,
        startupInput: input,
        promptQueue,
        query: queryRuntime,
        nativeOutputHandoff: stdoutHandoff,
        disposeNativeOutput: () => disposeNativeOutput(),
        runFork,
        streamFiber: undefined,
        queryClosureUncertain: false,
        startedAt,
        basePermissionMode: permissionMode,
        currentPermissionMode: initialPermissionMode ?? "default",
        nativePermissionModeRevision: 0,
        permissionModeChanging: false,
        currentApiModelId: apiModelId,
        selectedContextWindowTokens,
        resumeSessionId: existingResumeSessionId,
        resumeCursorDurable: existingResumeSessionId !== undefined,
        resumeBaseTurnCount,
        pendingApprovals,
        pendingUserInputs,
        turns: [],
        inFlightTools,
        backgroundTaskIds: new Set(),
        promptLifecycleByUuid: new Map(),
        capabilities: new Set(),
        fastModeRequested: fastMode,
        turnState: undefined,
        deferredTurnResult: undefined,
        lateRecoveryCompactUuid: undefined,
        lastFastModeNoticeKey: undefined,
        lastKnownContextWindow: selectedContextWindowTokens,
        lastKnownTokenUsage: undefined,
        responseGenerationClock: new ResponseGenerationClock(),
        usageAccounting: makeClaudeUsageAccounting(crypto.randomUUID(), resumeUsageBaseline),
        usageAccountingResetIds: new Set(),
        usageAccountingConversationId:
          resumeUsageBaseline?.status === "known"
            ? existingResumeSessionId?.toLowerCase()
            : undefined,
        usageAccountingResetOverflow: false,
        lastAssistantUuid: undefined,
        lastThreadStartedId: undefined,
        hasSubmittedUserPrompt: false,
        terminalAccessError: undefined,
        stopped: false,
      };
      yield* Ref.set(contextRef, context);
      if (admission?.stopped || (replaceIdleContext !== undefined && sessions.has(threadId))) {
        yield* Queue.shutdown(promptQueue);
        yield* Effect.sync(() => {
          queryRuntime.close();
          disposeNativeOutput();
        });
        return yield* new ProviderAdapterSessionClosedError({ provider: PROVIDER, threadId });
      }
      sessions.set(threadId, context);

      const sessionStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.started",
        eventId: sessionStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: sessionStartedStamp.createdAt,
        threadId,
        payload: initialResumeCursor !== undefined ? { resume: initialResumeCursor } : {},
        providerRefs: {},
      });

      const configuredStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.configured",
        eventId: configuredStamp.eventId,
        provider: PROVIDER,
        createdAt: configuredStamp.createdAt,
        threadId,
        payload: {
          config: {
            ...(apiModelId ? { model: apiModelId } : {}),
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(effectiveEffort ? { effort: effectiveEffort } : {}),
            ...(initialPermissionMode ? { permissionMode: initialPermissionMode } : {}),
            ...(permissionMode ? { basePermissionMode: permissionMode } : {}),
            ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
            ...(initialResumeSessionId !== undefined && existingResumeSessionId === undefined
              ? { droppedResumeReason: "missing-transcript" }
              : {}),
            ...(fastMode ? { fastMode: true } : {}),
          },
        },
        providerRefs: {},
      });

      const readyStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.state.changed",
        eventId: readyStamp.eventId,
        provider: PROVIDER,
        createdAt: readyStamp.createdAt,
        threadId,
        payload: {
          state: "ready",
        },
        providerRefs: {},
      });

      let streamFiber: Fiber.Fiber<void, never>;
      streamFiber = runFork(
        Effect.exit(runSdkStream(context)).pipe(
          Effect.flatMap((exit) => {
            if (context.stopped) {
              return Effect.void;
            }
            if (context.streamFiber === streamFiber) {
              context.streamFiber = undefined;
            }
            return handleStreamExit(context, exit);
          }),
        ),
      );
      context.streamFiber = streamFiber;
      streamFiber.addObserver(() => {
        if (context.streamFiber === streamFiber) {
          context.streamFiber = undefined;
        }
      });

      return {
        ...session,
      };
    },
  );

  const hasUnconfirmedInterrupt = (context: ClaudeSessionContext) => {
    if (context.pendingInterrupt !== undefined) return true;
    // A late negative cancellation is ambiguous. Wait for the original
    // query's terminal lifecycle frames, never retry or close a successor.
    if (context.unconfirmedInterruptInputs) {
      for (const uuid of context.unconfirmedInterruptInputs) {
        if (context.promptLifecycleByUuid.has(uuid)) return true;
      }
      delete context.unconfirmedInterruptInputs;
    }
    return false;
  };

  const stopConfirmationPending = () =>
    new ProviderAdapterRequestError({
      provider: PROVIDER,
      method: "turn/interrupt",
      detail: "Stop confirmation pending",
    });

  const startTurn = Effect.fn("sendTurn")(function* (input: ProviderSendTurnInput) {
    let context = yield* requireSession(input.threadId);
    if (hasUnconfirmedInterrupt(context)) return yield* stopConfirmationPending();
    const modelSelection =
      input.modelSelection !== undefined && input.modelSelection.instanceId === boundInstanceId
        ? input.modelSelection
        : undefined;

    if (context.turnState) {
      if (context.turnState.origin === "synthetic") {
        // Auto-close provider-initiated background output before beginning the
        // user's next explicit turn. A real user turn is never eligible for
        // this path because closing it would drop or split a queued follow-up.
        yield* completeTurn(context, "completed");
      } else {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/start",
          detail: `Claude turn '${context.turnState.turnId}' is already active; route additional input through turn/steer so Claude can queue it without interruption.`,
        });
      }
    }

    const desiredPermissionMode =
      input.interactionMode === undefined
        ? undefined
        : (resolveClaudePermissionMode({
            interactionMode: input.interactionMode,
            basePermissionMode: context.basePermissionMode,
          }) ?? "default");
    if (
      input.interactionMode !== undefined &&
      desiredPermissionMode !== context.currentPermissionMode &&
      !context.hasSubmittedUserPrompt
    ) {
      // A read can materialize a resumed query before the next mode is known.
      // Reopen only an unused query with the exact cursor and startup options.
      yield* startSession(
        {
          ...context.startupInput,
          interactionMode: input.interactionMode,
          resumeCursor: context.session.resumeCursor,
        },
        context,
      );
      context = yield* requireSession(input.threadId);
    }

    if (modelSelection?.model) {
      const apiModelId = resolveClaudeApiModelId(modelSelection);
      const selectedContextWindowTokens = resolveClaudeSelectedContextWindowTokens(modelSelection);
      if (context.currentApiModelId !== apiModelId) {
        yield* Effect.tryPromise({
          try: () => context.query.setModel(apiModelId),
          catch: (cause) => toRequestError(input.threadId, "turn/setModel", cause),
        });
        context.currentApiModelId = apiModelId;
      }
      context.selectedContextWindowTokens = selectedContextWindowTokens;
      if (selectedContextWindowTokens !== undefined) {
        context.lastKnownContextWindow = selectedContextWindowTokens;
      }
      context.session = {
        ...context.session,
        model: modelSelection.model,
      };
    }

    // Apply only real permission-mode transitions here. The session's initial
    // permission mode is already bound into query() options at startSession
    // time; issuing a redundant setPermissionMode() before Claude Code has
    // attached the first streamed user message can fail with "No message
    // found" / "No conversation found" on current Claude Agent SDK releases.
    if (context.turnState !== undefined || context.permissionModeChanging) {
      return yield* new ProviderAdapterPermissionModeChangePendingError();
    }
    if (
      desiredPermissionMode !== undefined &&
      desiredPermissionMode !== context.currentPermissionMode
    ) {
      if (!context.hasSubmittedUserPrompt) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/setPermissionMode",
          detail:
            "Claude permission mode cannot be changed before the first streamed user prompt. Start the Claude session with the first turn's interaction mode instead.",
        });
      }
      yield* Effect.tryPromise({
        try: async () => {
          const observedModeRevision = context.nativePermissionModeRevision;
          context.permissionModeChanging = true;
          try {
            const receipt = await context.query.setPermissionMode(desiredPermissionMode);
            if (receipt?.mode !== undefined) {
              context.currentPermissionMode = receipt.mode;
            } else if (context.nativePermissionModeRevision === observedModeRevision) {
              // Prefer a native report that arrived during the request.
              context.currentPermissionMode = desiredPermissionMode;
            }
          } finally {
            context.permissionModeChanging = false;
          }
        },
        catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
      });
    }

    const turnId = TurnId.make(yield* Random.nextUUIDv4);
    const message = yield* buildUserMessageEffect(input, {
      fileSystem,
      attachmentsDir: serverConfig.attachmentsDir,
      boundInstanceId,
      method: "turn/start",
      messageUuid: turnId,
    });
    const updatedAt = yield* nowIso;
    if (
      context.stopped ||
      sessions.get(input.threadId) !== context ||
      pendingTurnStarts.get(input.threadId)?.stopped
    ) {
      return yield* new ProviderAdapterSessionClosedError({
        provider: PROVIDER,
        threadId: input.threadId,
      });
    }
    if (
      desiredPermissionMode !== undefined &&
      context.currentPermissionMode !== desiredPermissionMode
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/setPermissionMode",
        detail: `Claude reports permission mode '${context.currentPermissionMode}'. Select a supported mode and try again.`,
      });
    }
    if (context.turnState !== undefined || context.permissionModeChanging) {
      return yield* new ProviderAdapterPermissionModeChangePendingError();
    }

    const turnState = makeClaudeTurnState({
      turnId,
      startedAt: updatedAt,
      origin: "user",
    });
    turnState.promptTextBytes = Buffer.byteLength(buildPromptText(input, boundInstanceId), "utf8");
    turnState.promptAttachmentCount = input.attachments?.length ?? 0;
    turnState.originalPromptMessage = message;

    context.turnState = turnState;
    context.session = {
      ...context.session,
      status: "running",
      activeTurnId: turnId,
      updatedAt,
    };

    const turnStartedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.started",
      eventId: turnStartedStamp.eventId,
      provider: PROVIDER,
      createdAt: turnStartedStamp.createdAt,
      threadId: context.session.threadId,
      turnId,
      payload: modelSelection?.model ? { model: modelSelection.model } : {},
      providerRefs: {},
    });

    if (pendingTurnStarts.get(input.threadId)?.stopped) {
      if (context.turnState === turnState) yield* completeTurn(context, "interrupted");
      return yield* new ProviderAdapterSessionClosedError({
        provider: PROVIDER,
        threadId: input.threadId,
      });
    }
    context.promptLifecycleByUuid.set(turnId, "submitted");
    yield* Queue.offer(context.promptQueue, {
      type: "message",
      message,
    }).pipe(
      Effect.mapError((cause) => toRequestError(input.threadId, "turn/start", cause)),
      Effect.tapError(() =>
        Effect.sync(() => {
          context.promptLifecycleByUuid.delete(turnId);
        }),
      ),
      Effect.tapError((error) =>
        completeTurn(context, "failed", toMessage(error, "Failed to queue Claude turn.")),
      ),
    );
    context.hasSubmittedUserPrompt = true;
    turnState.promptQueuedAt = yield* nowIso;
    scheduleClaudeTurnStartWatchdog(context, turnState);

    return {
      threadId: context.session.threadId,
      turnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  });

  const sendTurn: ClaudeAdapterShape["sendTurn"] = (input) =>
    Effect.gen(function* () {
      const submitted = yield* Deferred.make<void>();
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (pendingTurnStarts.has(input.threadId)) {
            return Effect.fail(new ProviderAdapterPermissionModeChangePendingError());
          }
          pendingTurnStarts.set(input.threadId, { submitted, stopped: false });
          return Effect.void;
        }),
        () => startTurn(input),
        () =>
          Effect.sync(() => {
            pendingTurnStarts.delete(input.threadId);
          }).pipe(Effect.andThen(Deferred.succeed(submitted, undefined))),
      );
    });

  const runInterrupt: (
    context: ClaudeSessionContext,
    interrupt: ClaudePendingInterrupt,
  ) => Effect.Effect<void, ProviderAdapterError> = Effect.fn("runInterrupt")(
    function* (context, interrupt) {
      const threadId = context.session.threadId;
      const isCurrentQuery = () => !context.stopped && sessions.get(threadId) === context;
      const ownsTurn = () => isCurrentQuery() && context.turnState === interrupt.turnState;
      if (!ownsTurn()) return yield* stopConfirmationPending();
      const submittedUuids = new Set(context.promptLifecycleByUuid.keys());

      // An explicit Stop always ends context-window recovery. Mark it cancelled
      // before awaiting the interrupt so a compact result racing this call can
      // never queue the prompt retry. If the pending recovery command (the
      // `/compact` or the retry) is confirmed cancelled while still queued,
      // Claude has nothing running to report a result for, so Cafe settles the
      // canonical turn as interrupted itself below. A command that already
      // started reports its own interrupted result instead.
      const recoveryTurnState = interrupt.turnState;
      const recovery = recoveryTurnState?.contextRecovery;
      const pendingRecoveryUuid =
        recovery === undefined || recovery.cancelled
          ? undefined
          : recovery.stage === "compacting"
            ? recovery.compactUuid
            : recovery.retryUuid;
      if (recovery !== undefined) {
        recovery.cancelled = true;
      }
      const confirmedCancelledUuids = new Set<string>();
      const settleCancelledContextRecovery = Effect.fn("settleCancelledContextRecovery")(
        function* () {
          if (
            pendingRecoveryUuid === undefined ||
            !confirmedCancelledUuids.has(pendingRecoveryUuid) ||
            !ownsTurn() ||
            recoveryTurnState?.contextRecovery !== recovery
          ) {
            return;
          }
          yield* Effect.logInfo("claude.contextRecovery.cancelledByInterrupt", {
            threadId,
            providerInstanceId: boundInstanceId,
            stage: recovery?.stage ?? "unknown",
          });
          if (!ownsTurn()) return;
          yield* finalizeTurnSegment(context, "interrupted");
          if (!ownsTurn()) return;
          yield* completeTurn(context, "interrupted", undefined, undefined, {
            segmentAlreadyFinalized: true,
          });
        },
      );

      // SDK control replies share stdout with streamed output. Wait for the
      // original receipt when the journal applies pressure so a delayed
      // response cannot retire a healthy session or invalidate queued input.
      const receipt = yield* Effect.tryPromise({
        try: () => context.query.interrupt(),
        catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
      });
      if (!isCurrentQuery()) return yield* stopConfirmationPending();

      // Claude Code 2.1.239+ can also report queued UUIDs atomically cancelled
      // by an interrupt. The public SDK Query API still uses the wrapper-style
      // contract (interrupt, then per-UUID cancellation), but accept the new
      // receipt field so a future exposed atomic path cannot leave Cafe's
      // local delivery ledger stale.
      let cancelledByInterruptCount = 0;
      for (const messageUuid of receipt?.cancelled ?? []) {
        if (submittedUuids.has(messageUuid) && context.promptLifecycleByUuid.delete(messageUuid)) {
          cancelledByInterruptCount += 1;
          confirmedCancelledUuids.add(messageUuid);
        }
      }

      // Claude Code 2.1.205+ returns UUIDs for queued inputs that survive an
      // interrupt. Cancel only UUIDs Cafe submitted: the receipt can include
      // internal cron/auto-resume commands, and upstream explicitly requires
      // clients to ignore unknown identifiers. Include locally submitted or
      // lifecycle-confirmed queued messages in case the SDK input writer has
      // not yet made them visible to the worker's receipt snapshot.
      const cancellationCandidates = new Set<string>();
      for (const [messageUuid, state] of context.promptLifecycleByUuid) {
        if (submittedUuids.has(messageUuid) && (state === "submitted" || state === "queued")) {
          cancellationCandidates.add(messageUuid);
        }
      }
      for (const messageUuid of receipt?.still_queued ?? []) {
        if (submittedUuids.has(messageUuid) && context.promptLifecycleByUuid.has(messageUuid)) {
          cancellationCandidates.add(messageUuid);
        }
      }

      if (cancellationCandidates.size === 0) {
        if (cancelledByInterruptCount > 0) {
          yield* Effect.logInfo("claude.turnInterrupt.queuedInputsCancelled", {
            threadId,
            providerInstanceId: boundInstanceId,
            confirmedCancellationCount: cancelledByInterruptCount,
            cancelledByInterruptCount,
            receiptCount: receipt?.still_queued.length ?? 0,
          });
        }
        yield* settleCancelledContextRecovery();
        return;
      }

      let confirmedCancellationCount = cancelledByInterruptCount;
      let unconfirmedCancellationCount = 0;
      const cancelAsyncMessage = context.query.cancelAsyncMessage;
      if (cancelAsyncMessage) {
        for (const messageUuid of cancellationCandidates) {
          if (!isCurrentQuery()) return yield* stopConfirmationPending();
          if (!context.promptLifecycleByUuid.has(messageUuid)) continue;
          const cancellation = yield* Effect.tryPromise({
            try: () => cancelAsyncMessage.call(context.query, messageUuid),
            catch: (cause) => toRequestError(threadId, "turn/cancelAsyncMessage", cause),
          }).pipe(Effect.exit);
          if (!isCurrentQuery()) return yield* stopConfirmationPending();
          if (Exit.isSuccess(cancellation) && cancellation.value === true) {
            confirmedCancellationCount += 1;
            context.promptLifecycleByUuid.delete(messageUuid);
            confirmedCancelledUuids.add(messageUuid);
          } else {
            unconfirmedCancellationCount += 1;
          }
        }
      } else {
        unconfirmedCancellationCount = cancellationCandidates.size;
      }

      if (unconfirmedCancellationCount === 0) {
        yield* Effect.logInfo("claude.turnInterrupt.queuedInputsCancelled", {
          threadId,
          providerInstanceId: boundInstanceId,
          confirmedCancellationCount,
          cancelledByInterruptCount,
          receiptCount: receipt?.still_queued.length ?? 0,
        });
        yield* settleCancelledContextRecovery();
        return;
      }

      if (!ownsTurn() || (yield* Clock.currentTimeMillis) >= interrupt.deadline) {
        if (isCurrentQuery()) context.unconfirmedInterruptInputs = cancellationCandidates;
        return yield* stopConfirmationPending();
      }
      // A false cancel result is ambiguous once Claude has dequeued a coalesced
      // batch. Retire the process instead of allowing an unconfirmed duplicate
      // to run after Cafe replays durable input through a fresh session.
      const publishWarning = emitRuntimeWarning(
        context,
        "Claude could not confirm cancellation of every queued input after interrupt; Cafe retired the provider session before accepting more input.",
        {
          candidateCount: cancellationCandidates.size,
          confirmedCancellationCount,
          unconfirmedCancellationCount,
          cancelledByInterruptCount,
          receiptCount: receipt?.still_queued.length ?? 0,
          interruptReceiptAdvertised: context.capabilities.has("interrupt_receipt_v1"),
          interruptCancelQueuedAdvertised: context.capabilities.has("interrupt_cancel_queued_v1"),
          messageLifecycleAdvertised: context.capabilities.has("msg_lifecycle_v1"),
        },
      );
      if (!boundedHandoff) yield* publishWarning;
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
        ...(boundedHandoff ? { publishBeforeExit: publishWarning } : {}),
      });
    },
  );

  const interruptTurn: ClaudeAdapterShape["interruptTurn"] = Effect.fn("interruptTurn")(
    function* (threadId, turnId) {
      const pending = pendingTurnStarts.get(threadId);
      const activeTurnId = sessions.get(threadId)?.turnState?.turnId;
      if (turnId !== undefined && turnId !== activeTurnId) {
        const current = sessions.get(threadId);
        if (
          current &&
          current.session.status === "ready" &&
          activeTurnId === undefined &&
          pending === undefined &&
          !hasUnconfirmedInterrupt(current) &&
          current.promptLifecycleByUuid.size === 0
        )
          return;
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/interrupt",
          detail: "Claude no longer owns the requested turn.",
        });
      }
      if (pending !== undefined) {
        pending.stopped = true;
        if (
          activeTurnId === undefined ||
          !sessions.get(threadId)?.promptLifecycleByUuid.has(activeTurnId)
        ) {
          return;
        }
      }
      const context = yield* requireSession(threadId);

      const beginInterrupt = Effect.uninterruptible(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (context.pendingInterrupt !== undefined) return context.pendingInterrupt;
          if (context.stopped || (turnId !== undefined && context.turnState?.turnId !== turnId)) {
            return yield* stopConfirmationPending();
          }
          const interrupt: ClaudePendingInterrupt = {
            turnState: context.turnState,
            deadline: now + 20_000,
            result: Deferred.makeUnsafe(),
          };
          context.pendingInterrupt = interrupt;
          // Abort only the caller's wait. The original native receipt, and
          // cancellation of its exact submitted UUIDs, can still arrive later.
          yield* runInterrupt(context, interrupt).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                delete context.pendingInterrupt;
              }).pipe(Effect.andThen(Deferred.done(interrupt.result, exit))),
            ),
            Effect.ignore,
            Effect.interruptible,
            Effect.forkIn(adapterScope),
          );
          return interrupt;
        }),
      );
      const interrupt = yield* beginInterrupt;
      const remaining = interrupt.deadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return yield* stopConfirmationPending();
      yield* Deferred.await(interrupt.result).pipe(
        Effect.timeoutOrElse({
          duration: remaining,
          orElse: () => Effect.fail(stopConfirmationPending()),
        }),
      );
    },
  );

  const readThread: ClaudeAdapterShape["readThread"] = Effect.fn("readThread")(
    function* (threadId) {
      const context = yield* requireSession(threadId);
      return yield* snapshotThread(context);
    },
  );

  const rollbackThread: ClaudeAdapterShape["rollbackThread"] = Effect.fn("rollbackThread")(
    function* (threadId, numTurns) {
      const context = yield* requireSession(threadId);
      const nextLength = Math.max(0, context.turns.length - numTurns);
      context.turns.splice(nextLength);
      yield* updateResumeCursor(context);
      return yield* snapshotThread(context);
    },
  );

  const respondToRequest: ClaudeAdapterShape["respondToRequest"] = Effect.fn("respondToRequest")(
    function* (threadId, requestId, decision) {
      const context = yield* requireSession(threadId);
      const pending = context.pendingApprovals.get(requestId);
      if (!pending) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/requestApproval/decision",
          detail: `Unknown pending approval request: ${requestId}`,
        });
      }
      if (decision === "acceptForSession" && !pending.sessionPermissionUpdates) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/requestApproval/decision",
          detail:
            "Session approval is unavailable for this request. Select Approve once to allow it.",
        });
      }

      context.pendingApprovals.delete(requestId);
      yield* Deferred.succeed(pending.decision, decision);
    },
  );

  const respondToUserInput: ClaudeAdapterShape["respondToUserInput"] = Effect.fn(
    "respondToUserInput",
  )(function* (threadId, requestId, answers) {
    const context = yield* requireSession(threadId);
    const pending = context.pendingUserInputs.get(requestId);
    if (!pending) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "item/tool/respondToUserInput",
        detail: `Unknown pending user-input request: ${requestId}`,
      });
    }

    context.pendingUserInputs.delete(requestId);
    yield* Deferred.succeed(pending.answers, answers);
  });

  const stopSession: ClaudeAdapterShape["stopSession"] = Effect.fn("stopSession")(
    function* (threadId) {
      const pending = pendingTurnStarts.get(threadId);
      if (pending !== undefined) pending.stopped = true;
      if (pending?.closingQuery !== undefined) yield* Deferred.await(pending.closingQuery);
      const existing = sessions.get(threadId);
      if (!existing && pending !== undefined) return;
      const context = existing ?? (yield* requireSession(threadId));
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
      });
    },
  );

  const listSessions: ClaudeAdapterShape["listSessions"] = () =>
    Effect.sync(() => Array.from(sessions.values(), ({ session }) => ({ ...session })));

  const hasSession: ClaudeAdapterShape["hasSession"] = (threadId) =>
    Effect.sync(() => {
      const context = sessions.get(threadId);
      return (context !== undefined && !context.stopped) || pendingTurnStarts.has(threadId);
    });

  const steerTurn: ClaudeAdapterShape["steerTurn"] = Effect.fn("steerTurn")(function* (
    input: ProviderSteerTurnInput,
  ) {
    const pendingStart = pendingTurnStarts.get(input.threadId);
    if (pendingStart !== undefined) yield* Deferred.await(pendingStart.submitted);
    const context = yield* requireSession(input.threadId);
    if (hasUnconfirmedInterrupt(context)) return yield* stopConfirmationPending();
    const turnState = context.turnState;
    const activeTurnId = context.session.activeTurnId ?? turnState?.turnId;

    if (context.session.status !== "running" || !turnState || !activeTurnId) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/steer",
        detail: `Claude session '${input.threadId}' has no active turn to steer.`,
      });
    }

    if (activeTurnId !== input.expectedTurnId) {
      if (input.interactionMode !== undefined || input.runtimeMode !== undefined) {
        return yield* new ProviderAdapterPermissionModeChangePendingError();
      }
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/steer",
        detail: `Claude active turn mismatch: expected '${input.expectedTurnId}' but session is running '${activeTurnId}'.`,
      });
    }

    const messageUuid = yield* Random.nextUUIDv4;
    const message = yield* buildUserMessageEffect(input, {
      fileSystem,
      attachmentsDir: serverConfig.attachmentsDir,
      boundInstanceId,
      method: "turn/steer",
      messageUuid,
    });
    if (context.stopped || context.turnState !== turnState) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/steer",
        detail: `Claude session '${input.threadId}' has no active turn to steer.`,
      });
    }
    if (hasUnconfirmedInterrupt(context)) return yield* stopConfirmationPending();
    if (
      (input.runtimeMode !== undefined && input.runtimeMode !== context.session.runtimeMode) ||
      (input.interactionMode !== undefined &&
        (resolveClaudePermissionMode({
          interactionMode: input.interactionMode,
          basePermissionMode: context.basePermissionMode,
        }) ?? "default") !== context.currentPermissionMode)
    ) {
      return yield* new ProviderAdapterPermissionModeChangePendingError();
    }

    // Official Claude Agent SDK streaming input mode is the long-lived,
    // interactive path: `query({ prompt: AsyncIterable<SDKUserMessage> })`
    // supports dynamic message queueing and interruption, and the local
    // package types document `streamInput()` as the multi-turn input pipe.
    // Claude does not expose a Codex-style expected-turn RPC, so Cafe binds the
    // steer to its own active turn id before queueing exactly one SDK user
    // message into the already-running prompt stream.
    context.promptLifecycleByUuid.set(messageUuid, "submitted");
    yield* Queue.offer(context.promptQueue, {
      type: "message",
      message,
    }).pipe(
      Effect.mapError((cause) => toRequestError(input.threadId, "turn/steer", cause)),
      Effect.tapError(() =>
        Effect.sync(() => {
          context.promptLifecycleByUuid.delete(messageUuid);
        }),
      ),
    );

    context.hasSubmittedUserPrompt = true;
    turnState.promptTextBytes =
      (turnState.promptTextBytes ?? 0) + Buffer.byteLength(input.input?.trim() ?? "", "utf8");
    turnState.promptAttachmentCount =
      (turnState.promptAttachmentCount ?? 0) + (input.attachments?.length ?? 0);

    return {
      threadId: context.session.threadId,
      turnId: activeTurnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  });

  const stopAll: ClaudeAdapterShape["stopAll"] = () =>
    Effect.forEach(
      sessions,
      ([, context]) =>
        stopSessionInternal(context, {
          emitExitEvent: true,
        }),
      { discard: true },
    );

  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      sessions,
      ([, context]) =>
        stopSessionInternal(context, {
          emitExitEvent: false,
          teardown: true,
        }).pipe(
          Effect.catch((cause) =>
            boundedHandoff
              ? Effect.logWarning("Failed to close Claude runtime query during adapter shutdown.")
              : emitRuntimeError(context, "Failed to close Claude runtime query.", cause),
          ),
        ),
      { discard: true },
    ).pipe(Effect.tap(() => Queue.shutdown(runtimeEventQueue))),
  );

  return {
    provider: PROVIDER,
    capabilities: {
      sessionModelSwitch: "in-session",
      liveSteer: "supported",
    },
    startSession,
    sendTurn,
    steerTurn,
    interruptTurn,
    readThread,
    rollbackThread,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    stopAll,
    get streamEvents() {
      return boundedHandoff
        ? Stream.fromEffectRepeat(Queue.take(runtimeEventQueue))
        : Stream.fromQueue(runtimeEventQueue);
    },
  } satisfies ClaudeAdapterShape;
});
