import {
  type ChatAttachment,
  CommandId,
  EventId,
  GROK_API_DRIVER_KIND,
  isChatOnlyProviderKind,
  ManualFollowUpId,
  MessageId,
  type ModelSelection,
  type OrchestrationMessage,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProjectId,
  type OrchestrationSession,
  type OrchestrationThread,
  type ProviderInteractionMode,
  ThreadId,
  type ProviderSession,
  type RuntimeMode,
  TurnId,
} from "@cafecode/contracts";
import { resolveCodexSubagentThreadLimit } from "@cafecode/shared/model";
import {
  isTemporaryWorktreeBranch,
  LEGACY_WORKTREE_BRANCH_PREFIX,
  WORKTREE_BRANCH_PREFIX,
} from "@cafecode/shared/git";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeDrainableWorker } from "@cafecode/shared/DrainableWorker";

import {
  resolveThreadWorkspaceCwd,
  resolveThreadWorkspaceDirectories,
} from "../../checkpointing/Utils.ts";
import { increment, orchestrationEventsProcessedTotal } from "../../observability/Metrics.ts";
import {
  ProviderAdapterPermissionModeChangePendingError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
} from "../../provider/Errors.ts";
import type { ProviderServiceError } from "../../provider/Errors.ts";
import { hasLiveProviderRuntimeOwner } from "../../provider/providerRuntimeOwnerEvidence.ts";
import {
  readPersistedAdditionalDirectories,
  readPersistedActiveTurnId,
  readPersistedCwd,
  readPersistedModelSelection,
} from "../../provider/providerRuntimeBindingPayload.ts";
import { resolveCodexContextWindow } from "../../provider/CodexContextWindow.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import { ServerConfig } from "../../config.ts";
import {
  composeSystemPromptProviderInput,
  readSystemPromptFileForInjection,
} from "../../systemPromptFile.ts";
const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const isProviderAdapterProcessError = Schema.is(ProviderAdapterProcessError);
const isClaudePermissionModeChangePendingError = Schema.is(
  ProviderAdapterPermissionModeChangePendingError,
);
const isProviderDriverKind = Schema.is(ProviderDriverKind);
const RAW_PROVIDER_PROCESS_FAILURE_PATTERN =
  /\b(?:ProviderAdapterProcessError|Provider adapter process error|process exited with code|Claude Code process exited|Codex CLI .*failed to run)\b/i;

type ProviderIntentEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.runtime-mode-set"
      | "thread.turn-start-requested"
      | "thread.turn-interrupt-requested"
      | "thread.turn-steer-requested"
      | "thread.approval-response-requested"
      | "thread.user-input-response-requested"
      | "thread.session-stop-requested"
      | "thread.goal-set-requested"
      | "thread.goal-clear-requested";
  }
>;

function toNonEmptyProviderInput(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

function mapProviderSessionStatusToOrchestrationStatus(
  status: "connecting" | "ready" | "running" | "error" | "closed",
): OrchestrationSession["status"] {
  switch (status) {
    case "connecting":
      return "starting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    default:
      return "ready";
  }
}

function areStringArraysEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  const normalizedLeft = left ?? [];
  const normalizedRight = right ?? [];
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((entry, index) => entry === normalizedRight[index])
  );
}

const turnStartKeyForEvent = (event: ProviderIntentEvent): string =>
  event.commandId !== null ? `command:${event.commandId}` : `event:${event.eventId}`;

const serverCommandId = (tag: string): CommandId =>
  CommandId.make(`server:${tag}:${crypto.randomUUID()}`);

const HANDLED_TURN_START_KEY_MAX = 10_000;
const HANDLED_TURN_START_KEY_TTL = Duration.minutes(30);
// Startup repairs retry while the daemon is busy at boot: four attempts spaced
// 15 s apart cover a journal replay or a large thread resume without leaving a
// genuinely lost turn projected as running until the next restart.
const STARTUP_REPAIR_RETRY_DELAY = Duration.seconds(15);
const STARTUP_REPAIR_RETRY_LIMIT = 4;
const REJECTED_PAID_TURN_RETRY_DELAYS = [
  Duration.millis(250),
  Duration.seconds(1),
  Duration.seconds(4),
  Duration.seconds(15),
  Duration.seconds(30),
];
const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
const DEFAULT_THREAD_TITLE = "New thread";
const RESTART_RECOVERY_COMMAND_PREFIX = "server:restart-recovery:";
const STALE_STEER_RECOVERY_COMMAND_PREFIX = "server:startup-post-terminal-stale-steer:";
const PAID_API_MANUAL_SEND_DETAIL = "Send a message manually to use the paid xAI API.";
const RESTART_RECOVERY_PROMPT = "Club Code restarted, continue what you were doing";
const RESTART_RECOVERY_DETAIL =
  "Club Code restarted while this provider turn was still projected as running, but no live provider runtime remained. Club Code started one durable continuation turn.";
const PROVIDER_CONTINUATION_BOOTSTRAP_TRANSCRIPT_MAX_CHARS = 40_000;
const PROVIDER_CONTINUATION_BOOTSTRAP_MIN_TRANSCRIPT_CHARS = 500;
const ORPHANED_TURN_START_RESTART_DETAIL =
  "Turn start was interrupted by application restart before a provider turn started. The prompt was not resent automatically to avoid duplicate provider work; resend the message to continue.";

export function providerErrorLabel(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : "unknown";
}

export function providerErrorLabelFromInstanceHint(input: {
  readonly instanceId?: string | undefined;
  readonly modelSelectionInstanceId?: string | undefined;
  readonly sessionProvider?: string | undefined;
}): string {
  return providerErrorLabel(
    input.instanceId ?? input.modelSelectionInstanceId ?? input.sessionProvider,
  );
}

function canReplaceThreadTitle(currentTitle: string, titleSeed?: string): boolean {
  const trimmedCurrentTitle = currentTitle.trim();
  if (trimmedCurrentTitle === DEFAULT_THREAD_TITLE) {
    return true;
  }

  const trimmedTitleSeed = titleSeed?.trim();
  return trimmedTitleSeed !== undefined && trimmedTitleSeed.length > 0
    ? trimmedCurrentTitle === trimmedTitleSeed
    : false;
}

function formatProviderBootstrapMessage(message: OrchestrationMessage): string | undefined {
  if (message.role === "assistant" && message.streaming) {
    return undefined;
  }
  const text = message.text.trim();
  const attachments = message.attachments ?? [];
  if (text.length === 0 && attachments.length === 0) {
    return undefined;
  }
  const role =
    message.role === "assistant" ? "Assistant" : message.role === "system" ? "System" : "User";
  const attachmentLine =
    attachments.length > 0
      ? `\n[attachments: ${attachments.map((attachment) => attachment.name).join(", ")}]`
      : "";
  return `${role}:\n${text.length > 0 ? text : "[no text]"}${attachmentLine}`;
}

function buildBoundedProviderBootstrapTranscript(input: {
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly currentMessageId: MessageId | undefined;
  readonly maxChars: number;
}): string | undefined {
  const formattedMessages = input.messages.flatMap((message) => {
    if (input.currentMessageId !== undefined && message.id === input.currentMessageId) {
      return [];
    }
    const formatted = formatProviderBootstrapMessage(message);
    return formatted === undefined ? [] : [formatted];
  });
  if (
    formattedMessages.length === 0 ||
    input.maxChars < PROVIDER_CONTINUATION_BOOTSTRAP_MIN_TRANSCRIPT_CHARS
  ) {
    return undefined;
  }

  const selected: string[] = [];
  let usedChars = 0;
  let omittedEarlierMessages = false;
  for (let index = formattedMessages.length - 1; index >= 0; index -= 1) {
    const block = formattedMessages[index] as string;
    const separatorChars = selected.length === 0 ? 0 : 2;
    const remaining = input.maxChars - usedChars - separatorChars;
    if (remaining <= 0) {
      omittedEarlierMessages = true;
      break;
    }
    if (block.length > remaining) {
      if (remaining >= PROVIDER_CONTINUATION_BOOTSTRAP_MIN_TRANSCRIPT_CHARS) {
        selected.unshift(`${block.slice(0, remaining - 32)}\n[message truncated]`);
      }
      omittedEarlierMessages = true;
      break;
    }
    selected.unshift(block);
    usedChars += block.length + separatorChars;
  }

  if (selected.length === 0) {
    return undefined;
  }
  if (omittedEarlierMessages) {
    selected.unshift("[Earlier Cafe-visible messages omitted due to length.]");
  }
  return selected.join("\n\n");
}

function composeProviderContinuationBootstrapInput(input: {
  readonly systemPrompt?: string | undefined;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly currentMessageId: MessageId | undefined;
  readonly currentUserInput: string | undefined;
}): string | undefined {
  const currentUserInput =
    input.currentUserInput ??
    "[No text was provided with this request. Use the attached input, if any, with the prior chat context.]";
  const prefix =
    "You are taking over an existing Club Code chat in a new provider session.\n" +
    "The previous provider session cannot be resumed by this provider, so Cafe is providing the visible prior chat transcript below. Use it as context for the current request; do not repeat or re-answer earlier messages unless asked.\n\n" +
    "Prior Cafe-visible chat transcript:\n";
  const suffix = `\n\nCurrent user request:\n${currentUserInput}`;
  const transcriptBudget = Math.min(
    PROVIDER_CONTINUATION_BOOTSTRAP_TRANSCRIPT_MAX_CHARS,
    PROVIDER_SEND_TURN_MAX_INPUT_CHARS -
      prefix.length -
      suffix.length -
      (input.systemPrompt
        ? (composeSystemPromptProviderInput({ systemPrompt: input.systemPrompt, userMessage: "x" })
            ?.length ?? 1) - 1
        : 0),
  );
  const transcript = buildBoundedProviderBootstrapTranscript({
    messages: input.messages,
    currentMessageId: input.currentMessageId,
    maxChars: transcriptBudget,
  });
  if (transcript === undefined) {
    return input.currentUserInput;
  }
  return `${prefix}${transcript}${suffix}`;
}

function findProviderAdapterRequestError(
  cause: Cause.Cause<unknown>,
): ProviderAdapterRequestError | undefined {
  const failReason = cause.reasons.find(Cause.isFailReason);
  return isProviderAdapterRequestError(failReason?.error) ? failReason.error : undefined;
}

/**
 * A provider instance is absent only when the local registry or remote daemon
 * says so explicitly. Transport errors such as `ECONNREFUSED` are operational
 * outages and must remain retryable failures instead of being rewritten as a
 * configuration problem.
 */
export function isProviderInstanceMissingError(error: ProviderServiceError): boolean {
  if (error._tag === "ProviderUnsupportedError" || error._tag === "ProviderInstanceNotFoundError") {
    return true;
  }
  return (
    error._tag === "ProviderAdapterRequestError" &&
    (error.remoteErrorTag === "ProviderUnsupportedError" ||
      error.remoteErrorTag === "ProviderInstanceNotFoundError")
  );
}

type CodexNonSteerableTurnKind = "review" | "compact";

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readCodexNonSteerableTurnKindFromData(
  value: unknown,
): CodexNonSteerableTurnKind | undefined {
  const data = readRecord(value);
  const codexErrorInfo = readRecord(data?.codexErrorInfo ?? data?.codex_error_info);
  const activeTurnNotSteerable = readRecord(
    codexErrorInfo?.activeTurnNotSteerable ?? codexErrorInfo?.active_turn_not_steerable,
  );
  const turnKind = activeTurnNotSteerable?.turnKind ?? activeTurnNotSteerable?.turn_kind;
  return turnKind === "review" || turnKind === "compact" ? turnKind : undefined;
}

function readNestedCodexNonSteerableTurnKind(
  value: unknown,
  seen = new WeakSet<object>(),
): CodexNonSteerableTurnKind | undefined {
  const structured = readCodexNonSteerableTurnKindFromData(value);
  if (structured !== undefined) {
    return structured;
  }

  const record = readRecord(value);
  if (record === undefined) {
    return undefined;
  }
  if (seen.has(record)) {
    return undefined;
  }
  seen.add(record);

  return (
    readNestedCodexNonSteerableTurnKind(record.data, seen) ??
    readNestedCodexNonSteerableTurnKind(record.cause, seen)
  );
}

function detectCodexNonSteerableTurnKind(
  cause: Cause.Cause<unknown>,
): CodexNonSteerableTurnKind | undefined {
  const providerError = findProviderAdapterRequestError(cause);
  const structured = readNestedCodexNonSteerableTurnKind(providerError?.cause);
  if (structured !== undefined) {
    return structured;
  }

  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`.toLowerCase();
  if (detail.includes("cannot steer a review turn")) {
    return "review";
  }
  if (detail.includes("cannot steer a compact turn")) {
    return "compact";
  }
  return undefined;
}

function findProviderAdapterProcessError(
  cause: Cause.Cause<unknown>,
): ProviderAdapterProcessError | undefined {
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (isProviderAdapterProcessError(error)) {
      return error;
    }
  }
  return undefined;
}

function sanitizeProviderFailureDetail(detail: string): string {
  return RAW_PROVIDER_PROCESS_FAILURE_PATTERN.test(detail)
    ? "Provider runtime exited while starting. Club Code attempted automatic fresh-session recovery; if this repeats, check the selected provider account, model access, and local CLI install."
    : detail;
}

function isUnsupportedLiveSteerFailure(cause: Cause.Cause<unknown>): boolean {
  const providerError = findProviderAdapterRequestError(cause);
  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`.toLowerCase();
  return detail.includes("does not support live steering");
}

function isClaudePermissionModeChangePending(cause: Cause.Cause<unknown>): boolean {
  const error = cause.reasons.find(Cause.isFailReason)?.error;
  return (
    isClaudePermissionModeChangePendingError(error) ||
    (isProviderAdapterRequestError(error) &&
      error.remoteErrorTag === "ProviderAdapterPermissionModeChangePendingError")
  );
}

function isCodexNoActiveTurnToSteerFailure(cause: Cause.Cause<unknown>): boolean {
  const providerError = findProviderAdapterRequestError(cause);
  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`.toLowerCase();
  return detail.includes("turn/steer") && detail.includes("no active turn to steer");
}

function detectCodexActiveTurnRunningStartFailure(cause: Cause.Cause<unknown>): TurnId | undefined {
  const providerError = findProviderAdapterRequestError(cause);
  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`;
  if (!detail.toLowerCase().includes("cannot start a new codex turn while active turn")) {
    return undefined;
  }
  const match = /active turn '([^']+)' is running/.exec(detail);
  return match?.[1] ? TurnId.make(match[1]) : undefined;
}

function codexNonSteerableDetail(turnKind: CodexNonSteerableTurnKind): string {
  return `Codex reported a ${turnKind} active turn. Club Code preserved this follow-up for automatic delivery after the active turn is ready.`;
}

function retryableFollowUpDetail(): string {
  return "Club Code preserved this follow-up for automatic delivery after the active turn is ready.";
}

function isUnknownPendingApprovalRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending approval request") ||
      detail.includes("unknown pending permission request")
    );
  }
  const message = Cause.pretty(cause);
  return (
    message.includes("unknown pending approval request") ||
    message.includes("unknown pending permission request")
  );
}

function isUnknownPendingUserInputRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    return error.detail.toLowerCase().includes("unknown pending user-input request");
  }
  return Cause.pretty(cause).toLowerCase().includes("unknown pending user-input request");
}

function stalePendingRequestDetail(
  requestKind: "approval" | "user-input",
  requestId: string,
): string {
  return `Stale pending ${requestKind} request: ${requestId}. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.`;
}

function buildGeneratedWorktreeBranchName(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, "")
    .replace(/['"`]/g, "");

  const withoutPrefix = [WORKTREE_BRANCH_PREFIX, LEGACY_WORKTREE_BRANCH_PREFIX].reduce(
    (value, prefix) => (value.startsWith(`${prefix}/`) ? value.slice(`${prefix}/`.length) : value),
    normalized,
  );

  const branchFragment = withoutPrefix
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  const safeFragment = branchFragment.length > 0 ? branchFragment : "update";
  return `${WORKTREE_BRANCH_PREFIX}/${safeFragment}`;
}

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const providerSessionDirectory = yield* ProviderSessionDirectory;
  const serverConfig = yield* ServerConfig;
  const gitWorkflow = yield* GitWorkflowService;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
  const textGeneration = yield* TextGeneration;
  const serverSettingsService = yield* ServerSettingsService;
  const handledTurnStartKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });
  const handledStaleSteerRecoveryKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });

  const hasHandledTurnStartRecently = (key: string) =>
    Cache.getOption(handledTurnStartKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const hasHandledStaleSteerRecoveryRecently = (key: string) =>
    Cache.getOption(handledStaleSteerRecoveryKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledStaleSteerRecoveryKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const threadModelSelections = new Map<string, ModelSelection>();
  const claudeActiveSendAdmissions = new Map<ThreadId, Deferred.Deferred<void>>();
  const codexContextSessionKeys = new Map<string, string>();

  const transitionManualFollowUpHandoff = Effect.fnUntraced(function* (input: {
    readonly outcome: "accepted" | "released";
    readonly threadId: ThreadId;
    readonly followUpId: ManualFollowUpId;
    readonly activationCommandId: CommandId;
    readonly occurredAt: string;
  }) {
    const stableCommandId = CommandId.make(
      `server:manual-follow-up-${input.outcome}:${input.activationCommandId}`,
    );
    yield* orchestrationEngine
      .dispatch(
        input.outcome === "accepted"
          ? {
              type: "thread.manual-follow-up.accept",
              commandId: stableCommandId,
              threadId: input.threadId,
              followUpId: input.followUpId,
              activationCommandId: input.activationCommandId,
              acceptedAt: input.occurredAt,
            }
          : {
              type: "thread.manual-follow-up.release",
              commandId: stableCommandId,
              threadId: input.threadId,
              followUpId: input.followUpId,
              activationCommandId: input.activationCommandId,
              releasedAt: input.occurredAt,
            },
      )
      .pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("provider command reactor could not transition manual follow-up", {
            outcome: input.outcome,
            threadId: input.threadId,
            followUpId: input.followUpId,
            activationCommandId: input.activationCommandId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
  });

  const transitionManualFollowUpForEvent = Effect.fnUntraced(function* (
    event: Extract<
      ProviderIntentEvent,
      { type: "thread.turn-start-requested" | "thread.turn-steer-requested" }
    >,
    outcome: "accepted" | "released",
  ) {
    const followUpId = event.payload.manualFollowUpId;
    const activationCommandId = event.payload.manualFollowUpActivationCommandId;
    if (followUpId === undefined || activationCommandId === undefined) {
      return;
    }
    const occurredAt = DateTime.formatIso(yield* DateTime.now);
    yield* transitionManualFollowUpHandoff({
      outcome,
      threadId: event.payload.threadId,
      followUpId,
      activationCommandId,
      occurredAt,
    });
  });

  /**
   * `listSessions()` answers with an empty array both when the provider owns no
   * session and when the daemon transport failed, because the remote provider
   * boundary historically degraded an inventory timeout into an empty list.
   * `listSessionsInventory()` separates those two facts, so an unreachable
   * daemon can never be mistaken for proof that provider work is absent.
   */
  interface ProviderSessionInventory {
    readonly inventoryAvailable: boolean;
    readonly sessions: ReadonlyArray<ProviderSession>;
  }

  interface ProviderSessionResolution extends ProviderSessionInventory {
    readonly session: ProviderSession | undefined;
  }

  const resolveProviderSessionInventory = Effect.fnUntraced(function* (threadId?: ThreadId) {
    return yield* providerService.listSessionsInventory().pipe(
      Effect.map(
        (inventory): ProviderSessionInventory => ({
          inventoryAvailable: inventory.available,
          sessions: inventory.available ? inventory.sessions : [],
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor could not list provider sessions", {
          ...(threadId !== undefined ? { threadId } : {}),
          cause: Cause.pretty(cause),
        }).pipe(
          Effect.as<ProviderSessionInventory>({
            inventoryAvailable: false,
            sessions: [],
          }),
        ),
      ),
    );
  });

  const resolveProviderSessionForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const inventory = yield* resolveProviderSessionInventory(threadId);
    return {
      ...inventory,
      session: inventory.sessions.find((session) => session.threadId === threadId),
    } satisfies ProviderSessionResolution;
  });

  const getProviderSessionForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return (yield* resolveProviderSessionForThread(threadId)).session;
  });

  const appendProviderFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind:
      | "provider.turn.start.failed"
      | "provider.turn.steer.failed"
      | "provider.turn.interrupt.failed"
      | "provider.approval.respond.failed"
      | "provider.user-input.respond.failed"
      | "provider.session.stop.failed"
      | "provider.goal.set.failed"
      | "provider.goal.clear.failed"
      | "provider.goal.replace.failed";
    readonly summary: string;
    readonly detail: string;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly requestId?: string;
    readonly messageId?: MessageId;
    readonly retryableFollowUp?: boolean;
    readonly retryAfter?: "active-turn";
    readonly codexNonSteerableTurnKind?: CodexNonSteerableTurnKind;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("provider-failure-activity"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: "error",
        kind: input.kind,
        summary: input.summary,
        payload: {
          detail: input.detail,
          ...(input.requestId ? { requestId: input.requestId } : {}),
          ...(input.messageId ? { messageId: input.messageId } : {}),
          ...(input.retryableFollowUp !== undefined
            ? { retryableFollowUp: input.retryableFollowUp }
            : {}),
          ...(input.retryAfter ? { retryAfter: input.retryAfter } : {}),
          ...(input.codexNonSteerableTurnKind
            ? { codexNonSteerableTurnKind: input.codexNonSteerableTurnKind }
            : {}),
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });

  const appendProviderDiagnosticActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind: string;
    readonly summary: string;
    readonly detail: string;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly tone?: "info" | "tool" | "approval" | "error";
    readonly payload?: Record<string, unknown>;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("provider-diagnostic-activity"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: input.tone ?? "info",
        kind: input.kind,
        summary: input.summary,
        payload: {
          message: input.summary,
          detail: input.detail,
          ...input.payload,
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });

  const formatFailureDetail = (cause: Cause.Cause<unknown>): string => {
    const failReason = cause.reasons.find(Cause.isFailReason);
    const providerError = isProviderAdapterRequestError(failReason?.error)
      ? failReason.error
      : undefined;
    if (providerError) {
      return sanitizeProviderFailureDetail(providerError.detail);
    }
    const processError = findProviderAdapterProcessError(cause);
    if (processError) {
      return sanitizeProviderFailureDetail(processError.detail);
    }
    return sanitizeProviderFailureDetail(Cause.pretty(cause));
  };

  const setThreadSession = (input: {
    readonly threadId: ThreadId;
    readonly session: OrchestrationSession;
    readonly createdAt: string;
    readonly expectedPendingTurnStart?: {
      readonly messageId: MessageId;
      readonly requestedAt: string;
    };
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.session.set",
      commandId: serverCommandId("provider-session-set"),
      threadId: input.threadId,
      session: input.session,
      ...(input.expectedPendingTurnStart !== undefined
        ? { expectedPendingTurnStart: input.expectedPendingTurnStart }
        : {}),
      createdAt: input.createdAt,
    });

  const setThreadSessionErrorOnTurnStartFailure = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly detail: string;
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThread(input.threadId);
    const session = thread?.session;
    if (!session) {
      return;
    }
    yield* setThreadSession({
      threadId: input.threadId,
      session: {
        ...session,
        status: session.status === "stopped" ? "stopped" : "ready",
        activeTurnId: null,
        lastError: input.detail,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  });

  const resolveProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    return yield* projectionSnapshotQuery
      .getProjectShellById(projectId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveConfiguredDriver = (instanceId: ModelSelection["instanceId"]) =>
    providerService.getInstanceInfo(instanceId).pipe(
      Effect.map((instance) => instance.driverKind),
      Effect.option,
    );

  const paidApiManualSendRequired = () =>
    new ProviderAdapterRequestError({
      provider: GROK_API_DRIVER_KIND,
      method: "thread.turn.start",
      detail: PAID_API_MANUAL_SEND_DETAIL,
    });

  const settleRejectedPaidTurnStart = (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
    resolution: ProviderSessionResolution,
  ) =>
    Effect.gen(function* () {
      const { threadId, messageId, createdAt } = event.payload;
      const pendingSession = (yield* resolveThread(threadId))?.session;
      if (pendingSession?.status !== "starting" || pendingSession.activeTurnId !== null) {
        return true;
      }
      if (!resolution.inventoryAvailable) {
        return false;
      }
      if (resolution.session?.status === "running" || resolution.session?.status === "connecting") {
        return true;
      }
      const settledAt = DateTime.formatIso(yield* DateTime.now);
      yield* setThreadSession({
        threadId,
        expectedPendingTurnStart: { messageId, requestedAt: createdAt },
        session: {
          ...pendingSession,
          status: "ready",
          updatedAt: pendingSession.updatedAt > settledAt ? pendingSession.updatedAt : settledAt,
          lastError: PAID_API_MANUAL_SEND_DETAIL,
        },
        createdAt: settledAt,
      }).pipe(Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void));
      return true;
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  // A backend that restarts while the daemon is briefly busy (journal replay,
  // a large resume) must not lose its one chance to repair stale projections.
  // The inventory-dependent repairs record an unavailable inventory here and
  // are re-run a bounded number of times from `start()`.
  const startupInventoryUnavailableRef = yield* Ref.make(false);

  const recoverInterruptedTurnStartsOnStartup = Effect.fn("recoverInterruptedTurnStartsOnStartup")(
    function* () {
      // This startup repair only needs thread shell/session state. Do not use
      // the full orchestration snapshot here: large long-running workspaces can
      // contain millions of persisted message/activity rows, and hydrating all
      // of them during backend boot can push Electron's Node runtime into OOM.
      //
      // An unreachable provider daemon is also not evidence that a turn start
      // was interrupted. Clearing `starting` sessions from an empty
      // transport-failure inventory would fabricate a user-visible failure for
      // provider work that is still running behind the stall.
      const inventory = yield* resolveProviderSessionInventory();
      if (!inventory.inventoryAvailable) {
        yield* Effect.logWarning("provider.restart-recovery.inventory-unavailable", {
          repair: "interrupted-turn-starts",
        });
        yield* Ref.set(startupInventoryUnavailableRef, true);
        return;
      }
      const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
      const activeProviderSessions = inventory.sessions;
      const runningProviderThreadIds = new Set(
        activeProviderSessions
          .filter((session) => session.status === "running")
          .map((session) => String(session.threadId)),
      );
      const interruptedThreads = shellSnapshot.threads.filter(
        (thread) =>
          thread.session?.status === "starting" &&
          thread.session.activeTurnId === null &&
          !runningProviderThreadIds.has(thread.id),
      );
      if (interruptedThreads.length === 0) {
        return;
      }
      const recoveredAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
      const observedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      yield* Effect.forEach(
        interruptedThreads,
        (thread) =>
          Effect.gen(function* () {
            const session = thread.session;
            if (session === null) {
              return;
            }
            // The inventory answered, but this backend is not necessarily the
            // only runtime: the detached daemon (mid-adoption) or an auxiliary
            // backend may still own the start. A binding with a live owner lease
            // is that proof; fabricating a start failure over it would race
            // real provider work.
            const bindingLookup = yield* providerSessionDirectory.getBinding(thread.id).pipe(
              Effect.map((binding) => ({
                available: true as const,
                binding: Option.getOrUndefined(binding),
              })),
              Effect.catchCause((cause) =>
                Effect.logWarning("provider.restart-recovery.bindings-unavailable", {
                  repair: "interrupted-turn-starts",
                  threadId: thread.id,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as({ available: false as const, binding: undefined })),
              ),
            );
            if (!bindingLookup.available) {
              return;
            }
            const binding = bindingLookup.binding;
            if (
              binding !== undefined &&
              (binding.status === "starting" || binding.status === "running") &&
              hasLiveProviderRuntimeOwner(binding.runtimePayload, observedAtMs)
            ) {
              yield* Effect.logDebug("provider.restart-recovery.live-runtime-owner", {
                repair: "interrupted-turn-starts",
                threadId: thread.id,
                bindingStatus: binding.status,
              });
              return;
            }
            yield* setThreadSession({
              threadId: thread.id,
              session: {
                ...session,
                status: "ready",
                activeTurnId: null,
                lastError: ORPHANED_TURN_START_RESTART_DETAIL,
                updatedAt: recoveredAt,
              },
              createdAt: recoveredAt,
            });
            yield* appendProviderFailureActivity({
              threadId: thread.id,
              kind: "provider.turn.start.failed",
              summary: "Provider turn start interrupted",
              detail: ORPHANED_TURN_START_RESTART_DETAIL,
              turnId: null,
              createdAt: recoveredAt,
            });
          }),
        { concurrency: 1 },
      );
      yield* Effect.logWarning(
        "provider command reactor cleared interrupted turn starts after restart",
        { threadCount: interruptedThreads.length },
      );
    },
  );

  const reconcileManualFollowUpHandoffsOnStartup = Effect.fn(
    "reconcileManualFollowUpHandoffsOnStartup",
  )(function* () {
    const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
    const candidateThreads = shellSnapshot.threads.filter(
      (thread) => thread.manualFollowUpCount > 0,
    );
    if (candidateThreads.length === 0) {
      return;
    }

    const providerSessions = yield* providerService.listSessions();
    const providerSessionByThreadId = new Map(
      providerSessions.map((session) => [String(session.threadId), session] as const),
    );
    let acceptedCount = 0;
    let releasedCount = 0;

    yield* Effect.forEach(
      candidateThreads,
      (shellThread) =>
        Effect.gen(function* () {
          const thread = yield* resolveThread(shellThread.id);
          const head = thread?.manualFollowUps[0];
          if (
            thread === undefined ||
            head === undefined ||
            head.status !== "handoff" ||
            head.activatedAt === null ||
            head.activationCommandId === null
          ) {
            return;
          }

          const activatedAtMs = Date.parse(head.activatedAt);
          const runtimeSession = providerSessionByThreadId.get(String(thread.id));
          const runtimeUpdatedAtMs =
            runtimeSession === undefined ? Number.NaN : Date.parse(runtimeSession.updatedAt);
          const projectedUpdatedAtMs =
            thread.session === null ? Number.NaN : Date.parse(thread.session.updatedAt);
          const runtimeProvesDelivery =
            runtimeSession !== undefined &&
            runtimeSession.status === "running" &&
            runtimeSession.activeTurnId !== undefined &&
            Number.isFinite(activatedAtMs) &&
            Number.isFinite(runtimeUpdatedAtMs) &&
            runtimeUpdatedAtMs >= activatedAtMs;
          const projectionProvesDelivery =
            thread.session !== null &&
            thread.session.status === "running" &&
            thread.session.activeTurnId !== null &&
            Number.isFinite(activatedAtMs) &&
            Number.isFinite(projectedUpdatedAtMs) &&
            projectedUpdatedAtMs >= activatedAtMs;
          const outcome =
            runtimeProvesDelivery || projectionProvesDelivery ? "accepted" : "released";

          yield* transitionManualFollowUpHandoff({
            outcome,
            threadId: thread.id,
            followUpId: head.id,
            activationCommandId: head.activationCommandId,
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });
          if (outcome === "accepted") {
            acceptedCount += 1;
          } else {
            releasedCount += 1;
          }
        }),
      { concurrency: 1 },
    );

    if (acceptedCount > 0 || releasedCount > 0) {
      yield* Effect.logWarning("provider command reactor reconciled manual follow-up handoffs", {
        acceptedCount,
        releasedCount,
      });
    }
  });

  const recoverOrphanedRunningTurnsOnStartup = Effect.fn("recoverOrphanedRunningTurnsOnStartup")(
    function* () {
      // The continuation this repair dispatches is a real provider turn against
      // the user's thread. Never derive "the provider lost this turn" from an
      // inventory that the daemon could not answer: a busy or restarting daemon
      // used to return an empty list, which turned every projected-running
      // thread into a duplicate turn racing live provider work.
      const inventory = yield* resolveProviderSessionInventory();
      if (!inventory.inventoryAvailable) {
        yield* Effect.logWarning("provider.restart-recovery.inventory-unavailable", {
          repair: "orphaned-running-turns",
        });
        yield* Ref.set(startupInventoryUnavailableRef, true);
        return;
      }
      const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
      const providerSessions = inventory.sessions;
      const liveRunningThreadIds = new Set(
        providerSessions
          .filter((session) => session.status === "running")
          .map((session) => String(session.threadId)),
      );
      const candidates = shellSnapshot.threads.filter(
        (thread) =>
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          // A user Stop lands as `interrupted`/`stopped` here (and as an
          // `interrupted` latest turn). Those threads are an explicit operator
          // cancellation boundary and must never receive a continuation.
          thread.session?.status === "running" &&
          thread.session.activeTurnId !== null &&
          thread.latestTurn?.state === "running" &&
          thread.latestTurn.turnId === thread.session.activeTurnId &&
          thread.manualFollowUpCount === 0 &&
          !thread.hasPendingApprovals &&
          !thread.hasPendingUserInput &&
          !liveRunningThreadIds.has(String(thread.id)),
      );
      if (candidates.length === 0) {
        return;
      }

      // A local `ProviderService` is not the only runtime that can own these
      // turns: the detached provider daemon and auxiliary web/dev backends share
      // the same durable session directory. The owner lease on each binding
      // (fresh heartbeat plus a live PID) is the restart-durable proof that some
      // process still owns the turn, so an absent local session alone is not
      // grounds for continuing it here.
      const observedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      let recoveredCount = 0;

      yield* Effect.forEach(
        candidates,
        (shellThread) =>
          Effect.gen(function* () {
            // Point lookups: the directory holds every binding ever written, while
            // the candidates are the few projected-running threads missing from
            // the live inventory. Scanning the whole table here scaled with the
            // lifetime of the database.
            const bindingLookup = yield* providerSessionDirectory.getBinding(shellThread.id).pipe(
              Effect.map((binding) => ({
                available: true as const,
                binding: Option.getOrUndefined(binding),
              })),
              Effect.catchCause((cause) =>
                Effect.logWarning("provider.restart-recovery.bindings-unavailable", {
                  repair: "orphaned-running-turns",
                  threadId: shellThread.id,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as({ available: false as const, binding: undefined })),
              ),
            );
            if (!bindingLookup.available) {
              // Without the directory there is no way to distinguish a lost turn
              // from one a live runtime still owns. Preserve provider work.
              return;
            }
            const binding = bindingLookup.binding;
            if (
              binding !== undefined &&
              (binding.status === "starting" || binding.status === "running") &&
              // The lease proves a process is alive, not that it still owns THIS
              // turn: a session whose turn completed while the backend was down
              // keeps a fresh heartbeat with `activeTurnId: null`, and that thread
              // must still be repaired rather than left projected as running.
              shellThread.session?.activeTurnId != null &&
              readPersistedActiveTurnId(binding.runtimePayload) ===
                String(shellThread.session.activeTurnId) &&
              hasLiveProviderRuntimeOwner(binding.runtimePayload, observedAtMs)
            ) {
              yield* Effect.logDebug("provider.restart-recovery.live-runtime-owner", {
                threadId: shellThread.id,
                bindingStatus: binding.status,
              });
              return;
            }
            const thread = yield* resolveThread(shellThread.id);
            if (
              thread === undefined ||
              thread.goal?.status === "active" ||
              thread.session === null ||
              thread.session.status !== "running" ||
              thread.session.activeTurnId !== shellThread.latestTurn?.turnId
            ) {
              return;
            }
            const interruptedTurnId = thread.session.activeTurnId;
            const recoveredAt = DateTime.formatIso(yield* DateTime.now);
            // A checkpoint can reach durable storage through the independent
            // checkpoint consumer even when chat lifecycle delivery was lost.
            // That is evidence of completed work, not an orphan to continue.
            // Only reconcile the exact projected turn after live-owner checks;
            // never use an older checkpoint to close newer provider work.
            if (
              thread.checkpoints.some(
                (checkpoint) =>
                  checkpoint.turnId === interruptedTurnId && checkpoint.status === "ready",
              )
            ) {
              yield* setThreadSession({
                threadId: thread.id,
                session: {
                  ...thread.session,
                  status: "ready",
                  activeTurnId: null,
                  lastError: null,
                  updatedAt: recoveredAt,
                },
                createdAt: recoveredAt,
              });
              return;
            }
            // A lost session may have reached xAI before Club Code recorded the result.
            // Resolve the saved selection as well because it can differ from that session.
            const recordedDriver = thread.session.providerName ?? binding?.provider;
            const recordedInstanceId =
              thread.session.providerInstanceId ?? binding?.providerInstanceId;
            const target = yield* resolveConfiguredDriver(thread.modelSelection.instanceId);
            const currentRecordedDriver =
              recordedInstanceId === undefined
                ? Option.fromNullishOr(recordedDriver)
                : recordedInstanceId === thread.modelSelection.instanceId
                  ? target
                  : yield* resolveConfiguredDriver(recordedInstanceId);
            const recordedGrok =
              recordedDriver === GROK_API_DRIVER_KIND ||
              binding?.provider === GROK_API_DRIVER_KIND ||
              Option.contains(currentRecordedDriver, GROK_API_DRIVER_KIND);
            const recordedRouteUnverified =
              recordedDriver === undefined ||
              !Option.contains(currentRecordedDriver, recordedDriver);
            if (
              recordedGrok ||
              recordedRouteUnverified ||
              Option.isNone(target) ||
              target.value === GROK_API_DRIVER_KIND
            ) {
              const detail = recordedGrok
                ? "The paid xAI request outcome is unknown after restart. Review the chat before sending a new message."
                : "Club Code ended the interrupted turn. Review the chat before sending a new message.";
              yield* setThreadSession({
                threadId: thread.id,
                session: {
                  ...thread.session,
                  status: "interrupted",
                  activeTurnId: null,
                  lastError: detail,
                  updatedAt: recoveredAt,
                },
                createdAt: recoveredAt,
              });
              yield* appendProviderDiagnosticActivity({
                threadId: thread.id,
                kind: "runtime.restart-recovery",
                summary: "Turn interrupted by restart",
                detail,
                turnId: interruptedTurnId,
                createdAt: recoveredAt,
                payload: { interruptedTurnId },
              });
              return;
            }
            const recoveryKey = `${thread.id}:${interruptedTurnId}`;

            // Clear only the stale runtime marker. The deterministic command id
            // below makes the continuation idempotent if startup is retried after
            // dispatch but before the new provider turn becomes visible.
            yield* setThreadSession({
              threadId: thread.id,
              session: {
                ...thread.session,
                status: "ready",
                activeTurnId: null,
                lastError: RESTART_RECOVERY_DETAIL,
                updatedAt: recoveredAt,
              },
              createdAt: recoveredAt,
            });
            yield* appendProviderDiagnosticActivity({
              threadId: thread.id,
              kind: "runtime.restart-recovery",
              summary: "Continuing after Club Code restart",
              detail: RESTART_RECOVERY_DETAIL,
              turnId: interruptedTurnId,
              createdAt: recoveredAt,
              payload: { interruptedTurnId },
            });
            yield* orchestrationEngine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(`${RESTART_RECOVERY_COMMAND_PREFIX}${recoveryKey}`),
              threadId: thread.id,
              message: {
                messageId: MessageId.make(`restart-recovery:${recoveryKey}`),
                role: "user",
                text: RESTART_RECOVERY_PROMPT,
                attachments: [],
              },
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchSource: "user",
              automaticRecovery: true,
              createdAt: recoveredAt,
            });
            recoveredCount += 1;
          }),
        { concurrency: 1, discard: true },
      );

      if (recoveredCount > 0) {
        yield* Effect.logWarning(
          "provider command reactor continued orphaned turns after restart",
          {
            threadCount: recoveredCount,
          },
        );
      }
    },
  );

  const resumeActiveCodexGoalsOnStartup = Effect.fn("resumeActiveCodexGoalsOnStartup")(
    function* () {
      const readModel = yield* projectionSnapshotQuery.getCommandReadModel();
      const activeGoalThreads = readModel.threads.filter(
        (thread) =>
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          thread.goal?.status === "active" &&
          // These are explicit operator cancellation boundaries. Materializing
          // an active Codex goal from either state can let app-server continue
          // it without a new user action, silently undoing Stop across restart.
          thread.session?.status !== "interrupted" &&
          thread.session?.status !== "stopped",
      );
      yield* Effect.forEach(
        activeGoalThreads,
        (thread) =>
          Effect.gen(function* () {
            const instanceId =
              thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
            const capabilities = yield* providerService.getCapabilities(instanceId);
            if (capabilities.threadGoals !== "supported") {
              return;
            }
            // Codex app-server owns automatic continuation. Materializing or
            // adopting the session is sufficient; Cafe must never manufacture
            // a hidden continuation prompt from the goal objective.
            yield* ensureSessionForThread(thread.id, thread.goal!.updatedAt, { thread });
          }).pipe(
            Effect.catchCause(() =>
              Effect.logWarning("provider goal resume failed during startup", {
                threadId: thread.id,
                providerInstanceId:
                  thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
                // Goal objectives are user content and are deliberately absent.
              }),
            ),
          ),
        { concurrency: 2, discard: true },
      );
    },
  );

  const ensureSessionForThread = Effect.fn("ensureSessionForThread")(function* (
    threadId: ThreadId,
    createdAt: string,
    options?: {
      readonly modelSelection?: ModelSelection;
      readonly thread?: OrchestrationThread;
      readonly project?: OrchestrationProjectShell;
      readonly activeSession?: ProviderSession | undefined;
      readonly activeSessionResolved?: boolean;
      readonly interactionMode?: ProviderInteractionMode;
      readonly paidApiSend?: { readonly manualInstanceId: ProviderInstanceId | undefined };
    },
  ) {
    const thread = options?.thread ?? (yield* resolveThread(threadId));
    if (!thread) {
      return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
    }

    const desiredRuntimeMode = thread.runtimeMode;
    const requestedModelSelection = options?.modelSelection;
    const resolveActiveSession = (threadId: ThreadId) =>
      providerService
        .listSessions()
        .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));

    const activeSession =
      options?.activeSessionResolved === true
        ? options.activeSession
        : yield* resolveActiveSession(threadId);
    const activeThreadSession =
      thread.session !== null && thread.session.status !== "stopped" && activeSession
        ? thread.session
        : null;
    if (
      activeThreadSession !== null &&
      activeSession !== undefined &&
      (activeThreadSession.providerInstanceId === undefined ||
        activeSession.providerInstanceId === undefined)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(activeThreadSession.providerName ?? undefined),
        method: "thread.turn.start",
        detail: `Thread '${threadId}' has an active provider session without a provider instance id.`,
      });
    }
    const currentInstanceId =
      activeThreadSession !== null &&
      activeSession !== undefined &&
      activeSession.providerInstanceId !== undefined
        ? activeSession.providerInstanceId
        : thread.session?.providerInstanceId !== undefined
          ? thread.session.providerInstanceId
          : thread.modelSelection.instanceId;
    const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
    const desiredInstanceId = desiredModelSelection.instanceId;
    const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
      Effect.mapError((error) =>
        isProviderInstanceMissingError(error)
          ? new ProviderAdapterRequestError({
              provider: providerErrorLabelFromInstanceHint({
                instanceId: String(desiredModelSelection.instanceId),
              }),
              method: "thread.turn.start",
              detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
              remoteErrorTag:
                error._tag === "ProviderAdapterRequestError" ? error.remoteErrorTag : error._tag,
              cause: error,
            })
          : error,
      ),
    );
    const desiredDriverKind = desiredInfo.driverKind;
    if (
      desiredDriverKind === GROK_API_DRIVER_KIND &&
      options?.paidApiSend !== undefined &&
      options.paidApiSend.manualInstanceId !== desiredInstanceId
    ) {
      return yield* paidApiManualSendRequired();
    }
    if (!isProviderDriverKind(desiredDriverKind)) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(String(desiredDriverKind)),
        method: "thread.turn.start",
        detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
      });
    }
    const preferredProvider: ProviderDriverKind = desiredDriverKind;
    const requestedInstanceChange = desiredInstanceId !== currentInstanceId;
    const currentInfo = requestedInstanceChange
      ? activeSession === undefined
        ? Option.none()
        : yield* providerService.getInstanceInfo(currentInstanceId).pipe(
            Effect.tapError(() =>
              Effect.logWarning(
                "provider command reactor could not resolve current provider instance while switching sessions",
                {
                  threadId,
                  currentInstanceId,
                  desiredInstanceId,
                  currentProvider: thread.session?.providerName ?? null,
                },
              ),
            ),
            Effect.option,
          )
      : Option.some(desiredInfo);
    const providerResumeIdentityChanged =
      requestedInstanceChange &&
      (Option.isNone(currentInfo) ||
        currentInfo.value.driverKind !== desiredInfo.driverKind ||
        currentInfo.value.continuationIdentity.continuationKey !==
          desiredInfo.continuationIdentity.continuationKey);
    const project = options?.project ?? (yield* resolveProject(thread.projectId));
    const workspaceDirectories = resolveThreadWorkspaceDirectories({
      thread,
      projects: project ? [project] : [],
    });
    const effectiveCwd = workspaceDirectories.cwd;
    const effectiveAdditionalDirectories = workspaceDirectories.additionalDirectories;
    const desiredCodexSubagentThreadLimit = resolveCodexSubagentThreadLimit(desiredModelSelection);

    const startProviderSession = (input?: {
      readonly resumeCursor?: unknown;
      readonly provider?: ProviderDriverKind;
    }) =>
      providerService.startSession(threadId, {
        threadId,
        ...(preferredProvider ? { provider: preferredProvider } : {}),
        providerInstanceId: desiredInstanceId,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(effectiveAdditionalDirectories.length > 0
          ? { additionalDirectories: effectiveAdditionalDirectories }
          : {}),
        modelSelection: desiredModelSelection,
        ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
        ...(options?.interactionMode !== undefined
          ? { interactionMode: options.interactionMode }
          : {}),
        ...(preferredProvider === "codex"
          ? { codexSubagentThreadLimit: desiredCodexSubagentThreadLimit }
          : {}),
        runtimeMode: desiredRuntimeMode,
      });

    const syncGoalAfterSessionMaterialization = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined || providerService.getGoal === undefined) {
          return;
        }
        const capabilities = yield* providerService.getCapabilities(session.providerInstanceId);
        if (capabilities.threadGoals !== "supported") {
          return;
        }

        // Keep the startup read and any immediately following goal mutation on
        // the reactor's serial command path. Sending a synthetic snapshot
        // through the independent provider-event bridge can let a delayed
        // pre-mutation "no goal" observation erase a newer RPC response.
        const goal = yield* providerService.getGoal({ threadId });
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        yield* orchestrationEngine.dispatch({
          type: "thread.goal.sync",
          commandId: CommandId.make(`provider-goal-session-sync:${crypto.randomUUID()}`),
          threadId,
          goal,
          createdAt: observedAt,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider goal session materialization sync failed", {
            threadId,
            provider: session.provider,
            providerInstanceId: session.providerInstanceId,
            cause: Cause.pretty(cause),
          }),
        ),
      );

    const desiredCodexContextKey = JSON.stringify(
      resolveCodexContextWindow(desiredModelSelection) ?? null,
    );
    const bindSessionToThread = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(session.provider),
            method: "thread.turn.start",
            detail: `Provider session '${session.threadId}' started without a provider instance id.`,
          });
        }
        yield* setThreadSession({
          threadId,
          session: {
            threadId,
            status:
              thread.session?.status === "starting" && thread.session.activeTurnId === null
                ? "starting"
                : mapProviderSessionStatusToOrchestrationStatus(session.status),
            providerName: session.provider,
            providerInstanceId: session.providerInstanceId,
            runtimeMode: desiredRuntimeMode,
            // Provider turn ids are not orchestration turn ids.
            activeTurnId: null,
            lastError: session.lastError ?? null,
            updatedAt: session.updatedAt,
          },
          createdAt,
        });
        if (preferredProvider === "codex")
          codexContextSessionKeys.set(threadId, desiredCodexContextKey);
        yield* syncGoalAfterSessionMaterialization(session);
      });

    const existingSessionThreadId =
      thread.session && thread.session.status !== "stopped" && activeSession ? thread.id : null;
    if (existingSessionThreadId && activeSession !== undefined) {
      const runtimeModeChanged = thread.runtimeMode !== thread.session?.runtimeMode;
      const cwdChanged = effectiveCwd !== activeSession?.cwd;
      const additionalDirectoriesChanged = !areStringArraysEqual(
        effectiveAdditionalDirectories,
        activeSession?.additionalDirectories,
      );
      const sessionModelSwitch = (yield* providerService.getCapabilities(desiredInstanceId))
        .sessionModelSwitch;
      const modelChanged =
        requestedModelSelection !== undefined &&
        requestedModelSelection.model !== activeSession?.model;
      const instanceChanged =
        requestedModelSelection !== undefined &&
        activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
      const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
      const previousModelSelection = threadModelSelections.get(threadId);
      const shouldRestartForModelSelectionChange =
        preferredProvider === "claudeAgent" &&
        requestedModelSelection !== undefined &&
        !Equal.equals(previousModelSelection, requestedModelSelection);
      // Context is startup configuration. Retain active work and apply changes
      // only when an idle session can resume with the selected budget.
      const codexContextWindowChanged =
        preferredProvider === "codex" &&
        activeSession.status !== "running" &&
        !activeSession.activeTurnId &&
        (codexContextSessionKeys.get(threadId) ?? "null") !== desiredCodexContextKey;
      const codexSubagentThreadLimitChanged =
        preferredProvider === "codex" &&
        activeSession.codexSubagentThreadLimit !== desiredCodexSubagentThreadLimit;

      if (
        !runtimeModeChanged &&
        !cwdChanged &&
        !additionalDirectoriesChanged &&
        !instanceChanged &&
        !providerResumeIdentityChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange &&
        !codexSubagentThreadLimitChanged &&
        !codexContextWindowChanged
      ) {
        return activeSession;
      }

      // Provider resume state is only meaningful inside the same provider
      // continuation identity. A cross-driver switch such as Claude -> Codex,
      // or a custom instance switch with a different continuation key, keeps
      // Cafe's durable thread history but must start a fresh provider session.
      const resumeCursor =
        shouldRestartForModelChange || providerResumeIdentityChanged
          ? undefined
          : (activeSession?.resumeCursor ?? undefined);
      yield* Effect.logInfo("provider command reactor restarting provider session", {
        threadId,
        existingSessionThreadId,
        currentProvider: activeSession?.provider,
        currentInstanceId,
        desiredInstanceId,
        desiredProvider: desiredModelSelection.instanceId,
        currentRuntimeMode: thread.session?.runtimeMode,
        desiredRuntimeMode: thread.runtimeMode,
        runtimeModeChanged,
        previousCwd: activeSession?.cwd,
        desiredCwd: effectiveCwd,
        cwdChanged,
        previousAdditionalDirectories: activeSession?.additionalDirectories ?? [],
        desiredAdditionalDirectories: effectiveAdditionalDirectories,
        additionalDirectoriesChanged,
        modelChanged,
        instanceChanged,
        providerResumeIdentityChanged,
        shouldRestartForModelChange,
        shouldRestartForModelSelectionChange,
        codexSubagentThreadLimitChanged,
        codexContextWindowChanged,
        previousCodexSubagentThreadLimit: activeSession.codexSubagentThreadLimit,
        desiredCodexSubagentThreadLimit,
        hasResumeCursor: resumeCursor !== undefined,
      });
      const restartedSession = yield* startProviderSession(
        resumeCursor !== undefined ? { resumeCursor } : undefined,
      );
      yield* Effect.logInfo("provider command reactor restarted provider session", {
        threadId,
        previousSessionId: existingSessionThreadId,
        restartedSessionThreadId: restartedSession.threadId,
        provider: restartedSession.provider,
        runtimeMode: restartedSession.runtimeMode,
        cwd: restartedSession.cwd,
        additionalDirectories: restartedSession.additionalDirectories,
      });
      yield* bindSessionToThread(restartedSession);
      return restartedSession;
    }

    const startedSession = yield* startProviderSession(undefined);
    yield* bindSessionToThread(startedSession);
    return startedSession;
  });

  const shouldBootstrapProviderContinuationContext = Effect.fn(
    "shouldBootstrapProviderContinuationContext",
  )(function* (input: {
    readonly thread: OrchestrationThread;
    readonly desiredModelSelection: ModelSelection;
    readonly activeSession?: ProviderSession | undefined;
  }) {
    const currentInstanceId =
      input.activeSession?.providerInstanceId ?? input.thread.session?.providerInstanceId;
    if (
      currentInstanceId === undefined ||
      currentInstanceId === input.desiredModelSelection.instanceId
    ) {
      return false;
    }

    const desiredInfo = yield* providerService
      .getInstanceInfo(input.desiredModelSelection.instanceId)
      .pipe(Effect.option);
    if (Option.isNone(desiredInfo)) {
      return false;
    }
    const currentInfo = yield* providerService.getInstanceInfo(currentInstanceId).pipe(
      Effect.tapError(() =>
        Effect.logWarning(
          "provider command reactor could not resolve current provider instance for context bootstrap",
          {
            threadId: input.thread.id,
            currentInstanceId,
            desiredInstanceId: input.desiredModelSelection.instanceId,
          },
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(currentInfo)) {
      return true;
    }
    return (
      currentInfo.value.driverKind !== desiredInfo.value.driverKind ||
      currentInfo.value.continuationIdentity.continuationKey !==
        desiredInfo.value.continuationIdentity.continuationKey
    );
  });

  /**
   * Decide whether a projected provider session may still be routed to without
   * re-running `ensureSessionForThread`.
   *
   * `runtimeMode` is checked against the projection because that is where a
   * `thread.runtime-mode-set` that could not reach a stalled daemon leaves the
   * two values disagreeing; it is also the security-relevant setting. The
   * remaining settings (`cwd`, `additionalDirectories`, `model`) are absent from
   * `OrchestrationSession`, so they are compared against the durable provider
   * session binding, which records what the runtime session was started with.
   * A missing or unreadable binding is deliberately not treated as a mismatch:
   * that would disable Club Code's "keep accepted prompts moving through
   * provider stalls" behaviour for every thread whose directory row has not been
   * written yet.
   */
  const projectedSessionSettingsAreCurrent = Effect.fnUntraced(function* (input: {
    readonly thread: OrchestrationThread;
    readonly requestedModelSelection: ModelSelection;
    readonly project?: OrchestrationProjectShell;
  }) {
    const thread = input.thread;
    const session = thread.session;
    if (session === null) {
      return false;
    }
    if (thread.runtimeMode !== session.runtimeMode) {
      yield* Effect.logDebug("provider.projected-route.settings-changed", {
        threadId: thread.id,
        setting: "runtimeMode",
      });
      return false;
    }

    const binding = yield* providerSessionDirectory.getBinding(thread.id).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor could not read provider session binding", {
          threadId: thread.id,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (binding === undefined) {
      return true;
    }
    if (binding.runtimeMode !== undefined && binding.runtimeMode !== thread.runtimeMode) {
      yield* Effect.logDebug("provider.projected-route.settings-changed", {
        threadId: thread.id,
        setting: "runtimeMode",
      });
      return false;
    }

    const project = input.project ?? (yield* resolveProject(thread.projectId));
    const workspaceDirectories = resolveThreadWorkspaceDirectories({
      thread,
      projects: project ? [project] : [],
    });
    const boundCwd = readPersistedCwd(binding.runtimePayload);
    if (
      boundCwd !== undefined &&
      workspaceDirectories.cwd !== undefined &&
      boundCwd !== workspaceDirectories.cwd
    ) {
      yield* Effect.logDebug("provider.projected-route.settings-changed", {
        threadId: thread.id,
        setting: "cwd",
      });
      return false;
    }
    const boundAdditionalDirectories = readPersistedAdditionalDirectories(binding.runtimePayload);
    if (
      boundAdditionalDirectories !== undefined &&
      !areStringArraysEqual(boundAdditionalDirectories, workspaceDirectories.additionalDirectories)
    ) {
      yield* Effect.logDebug("provider.projected-route.settings-changed", {
        threadId: thread.id,
        setting: "additionalDirectories",
      });
      return false;
    }
    // Compare the whole persisted selection (model plus options such as
    // reasoning effort or thinking level) against the requested one. The
    // binding's `modelSelection` is the raw selection written on the last
    // accepted turn, so this is apples-to-apples; the adapter-resolved `model`
    // slug is deliberately not used (Claude appends `[1m]`, Codex normalizes
    // aliases, which would report a change on every turn). Any difference falls
    // through to `ensureSessionForThread`, which owns model-switch semantics.
    const boundModelSelection = readPersistedModelSelection(binding.runtimePayload);
    if (
      boundModelSelection !== undefined &&
      !Equal.equals(boundModelSelection, input.requestedModelSelection)
    ) {
      yield* Effect.logDebug("provider.projected-route.settings-changed", {
        threadId: thread.id,
        setting: "modelSelection",
      });
      return false;
    }
    return true;
  });

  const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly messageId?: MessageId;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly modelSelection?: ModelSelection;
    readonly interactionMode?: ProviderInteractionMode;
    readonly createdAt: string;
    readonly thread?: OrchestrationThread;
    readonly project?: OrchestrationProjectShell;
    readonly providerSessionResolution?: ProviderSessionResolution;
    readonly paidApiManualSendInstanceId?: ProviderInstanceId;
  }) {
    const thread = input.thread ?? (yield* resolveThread(input.threadId));
    if (!thread) {
      return yield* Effect.die(
        new Error(`Thread '${input.threadId}' was not found in read model.`),
      );
    }
    const providerSessionResolution =
      input.providerSessionResolution ?? (yield* resolveProviderSessionForThread(input.threadId));
    const activeSession = providerSessionResolution.session;
    const requestedModelSelection =
      input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
    const requestedInstanceId = requestedModelSelection.instanceId;
    if (
      input.paidApiManualSendInstanceId !== requestedInstanceId &&
      (Option.contains(yield* resolveConfiguredDriver(requestedInstanceId), GROK_API_DRIVER_KIND) ||
        (activeSession?.provider === GROK_API_DRIVER_KIND &&
          activeSession.providerInstanceId === requestedInstanceId) ||
        (thread.session?.providerName === GROK_API_DRIVER_KIND &&
          thread.session.providerInstanceId === requestedInstanceId))
    ) {
      return yield* paidApiManualSendRequired();
    }
    const projectedSessionMatchesRequestedBinding =
      activeSession === undefined &&
      thread.session !== null &&
      thread.session.status !== "stopped" &&
      thread.session.providerName !== null &&
      thread.session.providerInstanceId !== undefined &&
      requestedModelSelection.instanceId === thread.session.providerInstanceId;
    // `ensureSessionForThread` is the only place that reconciles runtime mode,
    // cwd, additional directories and model selection against the session that
    // is actually running. Skipping it is safe only while the thread's desired
    // settings still match the bound session: otherwise a thread switched to a
    // stricter runtime mode (or a different workspace) during a daemon stall
    // would execute its next turn under the previous, more permissive session.
    const projectedSessionCanRoute =
      projectedSessionMatchesRequestedBinding &&
      (yield* projectedSessionSettingsAreCurrent({
        thread,
        requestedModelSelection,
        ...(input.project !== undefined ? { project: input.project } : {}),
      }));
    if (projectedSessionMatchesRequestedBinding) {
      // Record which of the two "no runtime session" cases this was: an
      // unreachable daemon, or a daemon that answered and owns no session for
      // this thread. Both take the same route, but only the first is expected.
      yield* Effect.logDebug("provider.projected-route.decided", {
        threadId: input.threadId,
        inventoryAvailable: providerSessionResolution.inventoryAvailable,
        routedThroughProjectedSession: projectedSessionCanRoute,
      });
    }
    const shouldBootstrapProviderContext =
      !projectedSessionCanRoute && input.modelSelection !== undefined
        ? yield* shouldBootstrapProviderContinuationContext({
            thread,
            desiredModelSelection: input.modelSelection,
            activeSession,
          })
        : false;
    // A missing inventory entry says nothing about whether the bound provider
    // session can be resumed, even now that `inventoryAvailable` distinguishes
    // an unreachable daemon from an empty answer: the remote boundary can be
    // reachable while a session it still owns is absent from that snapshot, and
    // treating that as "no session" produced a duplicate startSession attempt.
    // When the durable projection has the exact requested provider binding and
    // the thread's runtime settings still match it, let ProviderService.sendTurn
    // perform its authoritative hasSession/recovery check instead of abandoning
    // the accepted prompt. An explicit provider-instance switch, or a runtime
    // setting the running session no longer satisfies, still takes the normal
    // ensureSession path.
    const ensuredSession = projectedSessionCanRoute
      ? ({
          provider: ProviderDriverKind.make(thread.session!.providerName!),
          providerInstanceId: thread.session!.providerInstanceId!,
          status: thread.session!.status === "running" ? "running" : "ready",
          runtimeMode: thread.session!.runtimeMode,
          threadId: input.threadId,
          ...(thread.modelSelection.model !== undefined
            ? { model: thread.modelSelection.model }
            : {}),
          ...(thread.session!.activeTurnId !== null
            ? { activeTurnId: thread.session!.activeTurnId }
            : {}),
          createdAt: thread.createdAt,
          updatedAt: thread.session!.updatedAt,
        } satisfies ProviderSession)
      : yield* ensureSessionForThread(input.threadId, input.createdAt, {
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          thread,
          ...(input.project !== undefined ? { project: input.project } : {}),
          activeSession,
          activeSessionResolved: true,
          paidApiSend: { manualInstanceId: input.paidApiManualSendInstanceId },
          ...(input.interactionMode !== undefined
            ? { interactionMode: input.interactionMode }
            : {}),
        });
    if (
      ensuredSession.provider === GROK_API_DRIVER_KIND &&
      (input.paidApiManualSendInstanceId !== requestedInstanceId ||
        input.paidApiManualSendInstanceId !== ensuredSession.providerInstanceId)
    ) {
      return yield* paidApiManualSendRequired();
    }
    if (input.modelSelection !== undefined) {
      threadModelSelections.set(input.threadId, input.modelSelection);
    }
    const normalizedInput = toNonEmptyProviderInput(input.messageText);
    const isFirstUserMessageTurn =
      input.messageId !== undefined &&
      thread.messages.filter((entry) => entry.role === "user" && entry.id !== input.messageId)
        .length === 0;
    // Codex and Claude receive guidance through native session instructions.
    // Other providers retain the existing first-turn compatibility path.
    const systemPrompt =
      isFirstUserMessageTurn &&
      ensuredSession.provider !== "codex" &&
      ensuredSession.provider !== "claudeAgent" &&
      ensuredSession.provider !== GROK_API_DRIVER_KIND
        ? yield* readSystemPromptFileForInjection(serverConfig.systemPromptPath)
        : undefined;
    const contextualInput =
      shouldBootstrapProviderContext && ensuredSession.provider !== GROK_API_DRIVER_KIND
        ? yield* resolveThread(input.threadId).pipe(
            Effect.map((latestThread) =>
              composeProviderContinuationBootstrapInput({
                systemPrompt,
                messages: (latestThread ?? thread).messages,
                currentMessageId: input.messageId,
                currentUserInput: normalizedInput,
              }),
            ),
          )
        : normalizedInput;
    const providerInput =
      systemPrompt !== undefined
        ? composeSystemPromptProviderInput({ systemPrompt, userMessage: contextualInput })
        : contextualInput;
    const normalizedAttachments = input.attachments ?? [];
    const sessionModelSwitch = projectedSessionCanRoute
      ? ("unsupported" as const)
      : ensuredSession.providerInstanceId === undefined
        ? yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(ensuredSession.provider),
            method: "thread.turn.start",
            detail: `Active provider session '${ensuredSession.threadId}' is missing a provider instance id.`,
          })
        : (yield* providerService.getCapabilities(ensuredSession.providerInstanceId))
            .sessionModelSwitch;
    const modelForTurn =
      ensuredSession.provider === GROK_API_DRIVER_KIND
        ? requestedModelSelection
        : sessionModelSwitch === "unsupported" && input.modelSelection === undefined
          ? ensuredSession.model !== undefined
            ? {
                ...requestedModelSelection,
                model: ensuredSession.model,
              }
            : requestedModelSelection
          : input.modelSelection;

    return {
      threadId: input.threadId,
      ...(providerInput ? { input: providerInput } : {}),
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
      ...(ensuredSession.provider === GROK_API_DRIVER_KIND &&
      input.paidApiManualSendInstanceId !== undefined
        ? { paidApiManualSendInstanceId: input.paidApiManualSendInstanceId }
        : {}),
      ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
    };
  });

  const markThreadRunningFromSendTurnResult = Effect.fn("markThreadRunningFromSendTurnResult")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly createdAt?: string;
    }) {
      const thread = yield* resolveThread(input.threadId);
      const providerSessions = yield* providerService
        .listSessions()
        .pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<ProviderSession>>([])));
      const activeProviderSession = providerSessions.find(
        (session) => session.threadId === input.threadId,
      );
      const currentSession = thread?.session ?? null;

      if (
        currentSession?.status === "running" &&
        currentSession.activeTurnId !== null &&
        currentSession.activeTurnId !== input.turnId
      ) {
        yield* Effect.logWarning("provider command reactor skipped stale sendTurn running marker", {
          threadId: input.threadId,
          currentActiveTurnId: currentSession.activeTurnId,
          sendTurnActiveTurnId: input.turnId,
        });
        return;
      }

      const providerName = activeProviderSession?.provider ?? currentSession?.providerName;
      if (providerName === undefined) {
        yield* Effect.logWarning(
          "provider command reactor could not mark sendTurn result running",
          {
            threadId: input.threadId,
            turnId: input.turnId,
            reason: "missing-provider-session",
          },
        );
        return;
      }

      const providerInstanceId =
        activeProviderSession?.providerInstanceId ?? currentSession?.providerInstanceId;
      const runtimeMode =
        activeProviderSession?.runtimeMode ??
        currentSession?.runtimeMode ??
        thread?.runtimeMode ??
        DEFAULT_RUNTIME_MODE;
      // `sendTurn` returns an ACK from the provider boundary. For Codex this
      // can be a provisional turn id, while the later runtime notification is
      // the authoritative provider-owned turn. Stamp this local marker at the
      // original request/recovery time so projection monotonicity prefers the
      // concrete runtime event when it arrives with its provider timestamp.
      const updatedAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);

      yield* setThreadSession({
        threadId: input.threadId,
        session: {
          threadId: input.threadId,
          status: "running",
          providerName,
          ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
          runtimeMode,
          activeTurnId: input.turnId,
          lastError: null,
          updatedAt,
        },
        createdAt: updatedAt,
      });
    },
  );

  const recoverPostTerminalStaleSteerMessagesOnStartup = Effect.fn(
    "recoverPostTerminalStaleSteerMessagesOnStartup",
  )(function* () {
    // Match Codex CLI/TUI stale-steer recovery without bootstrapping every
    // historical message and work-log row. A terminal Codex thread is not by
    // itself a recovery candidate: mature workspaces can have dozens of those,
    // including multi-gigabyte transcripts. SQL first proves that the latest
    // turn contains a user message recorded after completion; only those exact
    // thread ids may cross the bounded thread-detail boundary below.
    const staleSteerCandidateThreadIds = new Set(
      yield* projectionSnapshotQuery.getPostTerminalStaleSteerCandidateThreadIds(),
    );
    if (staleSteerCandidateThreadIds.size === 0) {
      return;
    }

    const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
    const activeProviderSessions = yield* providerService.listSessions();
    const runningProviderThreadIds = new Set(
      activeProviderSessions
        .filter((session) => session.status === "running")
        .map((session) => String(session.threadId)),
    );
    const terminalStates = new Set(["completed", "error", "interrupted"]);
    const recoveredAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    let recoveredCount = 0;

    const candidateThreads = shellSnapshot.threads.filter((thread) => {
      const latestTurn = thread.latestTurn;
      return (
        staleSteerCandidateThreadIds.has(thread.id) &&
        latestTurn !== null &&
        latestTurn.completedAt !== null &&
        terminalStates.has(latestTurn.state) &&
        thread.session?.providerName === "codex" &&
        !runningProviderThreadIds.has(thread.id)
      );
    });

    yield* Effect.forEach(
      candidateThreads,
      (threadShell) =>
        Effect.gen(function* () {
          const thread = yield* projectionSnapshotQuery
            .getThreadDetailById(threadShell.id)
            .pipe(Effect.map(Option.getOrUndefined));
          if (thread === undefined) {
            return;
          }

          const latestTurn = thread.latestTurn;
          if (
            latestTurn === null ||
            latestTurn.completedAt === null ||
            !terminalStates.has(latestTurn.state) ||
            thread.session?.providerName !== "codex" ||
            runningProviderThreadIds.has(thread.id)
          ) {
            return;
          }

          const staleSteerMessage = thread.messages
            .filter(
              (message) =>
                message.role === "user" &&
                message.turnId === latestTurn.turnId &&
                message.createdAt > latestTurn.completedAt!,
            )
            .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
          if (staleSteerMessage === undefined) {
            return;
          }
          const target = yield* resolveConfiguredDriver(thread.modelSelection.instanceId);
          if (Option.isNone(target) || target.value === GROK_API_DRIVER_KIND) {
            return;
          }

          const hasStaleSteerRecoveryDiagnostic = thread.activities.some(
            (activity) =>
              activity.kind === "runtime.warning" &&
              activity.summary === "Steer submitted as next turn" &&
              readRecord(activity.payload)?.messageId === staleSteerMessage.id,
          );
          if (!hasStaleSteerRecoveryDiagnostic) {
            return;
          }

          const recoveryKey = [
            "startup-post-terminal-stale-steer",
            thread.id,
            staleSteerMessage.id,
            latestTurn.turnId,
          ].join(":");
          if (yield* hasHandledStaleSteerRecoveryRecently(recoveryKey)) {
            return;
          }

          yield* appendProviderDiagnosticActivity({
            threadId: thread.id,
            kind: "runtime.warning",
            summary: "Stranded steer recovered as next turn",
            detail:
              "Club Code found a user steer that was recorded after the previous provider turn had already become terminal. It is submitting that message as the next turn on startup, matching upstream Codex CLI/TUI stale-active-turn recovery.",
            turnId: latestTurn.turnId,
            createdAt: recoveredAt,
            payload: {
              method: "startup/reconcile-stale-steer",
              recovery: "turn-start-after-post-terminal-steer",
              messageId: staleSteerMessage.id,
              staleTurnId: latestTurn.turnId,
              previousTurnState: latestTurn.state,
              previousTurnCompletedAt: latestTurn.completedAt,
            },
          });

          yield* setThreadSession({
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "ready",
              providerName: thread.session?.providerName ?? null,
              ...(thread.session?.providerInstanceId !== undefined
                ? { providerInstanceId: thread.session.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? thread.runtimeMode,
              activeTurnId: null,
              lastError: null,
              updatedAt: recoveredAt,
            },
            createdAt: recoveredAt,
          });

          yield* orchestrationEngine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(
              `${STALE_STEER_RECOVERY_COMMAND_PREFIX}${thread.id}:${staleSteerMessage.id}:${latestTurn.turnId}`,
            ),
            threadId: thread.id,
            message: {
              messageId: staleSteerMessage.id,
              role: "user",
              text: staleSteerMessage.text,
              attachments: staleSteerMessage.attachments ?? [],
            },
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            automaticRecovery: true,
            createdAt: recoveredAt,
          });
          recoveredCount += 1;
        }).pipe(
          Effect.catchCause((cause) =>
            appendProviderFailureActivity({
              threadId: threadShell.id,
              kind: "provider.turn.start.failed",
              summary: "Provider turn start failed",
              detail: `Automatic post-terminal steer recovery failed: ${Cause.pretty(cause)}`,
              turnId: threadShell.latestTurn?.turnId ?? null,
              createdAt: recoveredAt,
            }),
          ),
        ),
      { concurrency: 1 },
    );

    if (recoveredCount > 0) {
      yield* Effect.logWarning("provider command reactor recovered post-terminal stale steers", {
        threadCount: recoveredCount,
      });
    }
  });

  const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fn(
    "maybeGenerateAndRenameWorktreeBranchForFirstTurn",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
  }) {
    if (!input.branch || !input.worktreePath) {
      return;
    }
    if (!isTemporaryWorktreeBranch(input.branch)) {
      return;
    }

    const oldBranch = input.branch;
    const cwd = input.worktreePath;
    const attachments = input.attachments ?? [];
    yield* Effect.gen(function* () {
      const { textGenerationModelSelection: modelSelection } =
        yield* serverSettingsService.getSettings;

      const generated = yield* textGeneration.generateBranchName({
        cwd,
        message: input.messageText,
        ...(attachments.length > 0 ? { attachments } : {}),
        modelSelection,
      });
      if (!generated) return;

      const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
      if (targetBranch === oldBranch) return;

      const renamed = yield* gitWorkflow.renameBranch({ cwd, oldBranch, newBranch: targetBranch });
      yield* orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: serverCommandId("worktree-branch-rename"),
        threadId: input.threadId,
        branch: renamed.branch,
        worktreePath: cwd,
      });
      yield* vcsStatusBroadcaster.refreshStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to generate or rename worktree branch", {
          threadId: input.threadId,
          cwd,
          oldBranch,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly titleSeed?: string;
    }) {
      const attachments = input.attachments ?? [];
      yield* Effect.gen(function* () {
        const { textGenerationModelSelection: modelSelection } =
          yield* serverSettingsService.getSettings;

        const generated = yield* textGeneration.generateThreadTitle({
          cwd: input.cwd,
          message: input.messageText,
          ...(attachments.length > 0 ? { attachments } : {}),
          modelSelection,
        });
        if (!generated) return;

        const thread = yield* resolveThread(input.threadId);
        if (!thread) return;
        if (!canReplaceThreadTitle(thread.title, input.titleSeed)) {
          return;
        }

        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: serverCommandId("thread-title-rename"),
          threadId: input.threadId,
          title: generated.title,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider command reactor failed to generate or rename thread title", {
            threadId: input.threadId,
            cwd: input.cwd,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    },
  );

  const processTurnStartRequested = Effect.fn("processTurnStartRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
  ) {
    const acceptManualFollowUp = () => transitionManualFollowUpForEvent(event, "accepted");
    const releaseManualFollowUp = () => transitionManualFollowUpForEvent(event, "released");
    const key = turnStartKeyForEvent(event);
    if (yield* hasHandledTurnStartRecently(key)) {
      return;
    }

    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const project = yield* resolveProject(thread.projectId);

    const message = thread.messages.find((entry) => entry.id === event.payload.messageId);
    if (!message || message.role !== "user") {
      yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.start.failed",
        summary: "Provider turn start failed",
        detail: `User message '${event.payload.messageId}' was not found for turn start request.`,
        turnId: null,
        createdAt: event.payload.createdAt,
      });
      yield* releaseManualFollowUp();
      return;
    }

    const isFirstUserMessageTurn =
      thread.messages.filter((entry) => entry.role === "user").length === 1;
    if (isFirstUserMessageTurn) {
      const generationCwd =
        resolveThreadWorkspaceCwd({
          thread,
          projects: project ? [project] : [],
        }) ?? process.cwd();
      const generationInput = {
        messageText: message.text,
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        ...(event.payload.titleSeed !== undefined ? { titleSeed: event.payload.titleSeed } : {}),
      };

      yield* maybeGenerateAndRenameWorktreeBranchForFirstTurn({
        threadId: event.payload.threadId,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        ...generationInput,
      }).pipe(Effect.forkScoped);

      if (canReplaceThreadTitle(thread.title, event.payload.titleSeed)) {
        yield* maybeGenerateThreadTitleForFirstTurn({
          threadId: event.payload.threadId,
          cwd: generationCwd,
          ...generationInput,
        }).pipe(Effect.forkScoped);
      }
    }

    const handleTurnStartFailure = (cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }
      const detail = formatFailureDetail(cause);
      return setThreadSessionErrorOnTurnStartFailure({
        threadId: event.payload.threadId,
        detail,
        createdAt: event.payload.createdAt,
      }).pipe(
        Effect.flatMap(() =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start failed",
            detail,
            turnId: null,
            createdAt: event.payload.createdAt,
          }),
        ),
        Effect.ensuring(releaseManualFollowUp()),
        Effect.asVoid,
      );
    };

    const recoverTurnStartFailure = (cause: Cause.Cause<unknown>) =>
      handleTurnStartFailure(cause).pipe(
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to recover turn start failure", {
            eventType: event.type,
            threadId: event.payload.threadId,
            cause: Cause.pretty(recoveryCause),
            originalCause: Cause.pretty(cause),
          }),
        ),
      );

    const providerSessionResolution = yield* resolveProviderSessionForThread(
      event.payload.threadId,
    );
    const runtimeActiveSession = providerSessionResolution.session;
    // Resolve the desired selection exactly as `buildSendTurnRequestForThread`
    // does: an explicit payload selection, else the reactor's per-thread cache
    // (set by an earlier explicit turn), else the projected thread default.
    // Reading only the projection here misclassified a follow-up without a
    // selection as a provider switch and stopped the running turn.
    const desiredModelSelection =
      event.payload.modelSelection ?? threadModelSelections.get(thread.id) ?? thread.modelSelection;
    const paidApiManualSendInstanceId =
      event.payload.manualSend === true &&
      event.payload.dispatchSource !== "auto-nudge" &&
      event.commandId?.startsWith(RESTART_RECOVERY_COMMAND_PREFIX) !== true &&
      event.commandId?.startsWith(STALE_STEER_RECOVERY_COMMAND_PREFIX) !== true
        ? event.payload.modelSelection?.instanceId
        : undefined;
    const desiredInstanceId = desiredModelSelection.instanceId;
    if (
      paidApiManualSendInstanceId !== desiredInstanceId &&
      (Option.contains(yield* resolveConfiguredDriver(desiredInstanceId), GROK_API_DRIVER_KIND) ||
        (runtimeActiveSession?.provider === GROK_API_DRIVER_KIND &&
          runtimeActiveSession.providerInstanceId === desiredInstanceId))
    ) {
      if (!(yield* settleRejectedPaidTurnStart(event, providerSessionResolution))) {
        yield* Effect.gen(function* () {
          for (const delay of REJECTED_PAID_TURN_RETRY_DELAYS) {
            yield* Effect.sleep(delay);
            const resolution = yield* resolveProviderSessionForThread(event.payload.threadId);
            if (yield* settleRejectedPaidTurnStart(event, resolution)) {
              return;
            }
          }
        }).pipe(Effect.forkScoped);
      }
      yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.start.failed",
        summary: "Provider turn start failed",
        detail: PAID_API_MANUAL_SEND_DETAIL,
        turnId: null,
        createdAt: event.payload.createdAt,
      }).pipe(Effect.ensuring(releaseManualFollowUp()));
      return;
    }
    // A live runtime turn only justifies steering when it belongs to the exact
    // provider instance this turn asked for. When the user switched providers
    // (or instances) while the previous turn was still running, steering would
    // deliver the message to the outgoing provider and silently discard the
    // switch. Treat that as a provider switch and let the normal stop/start
    // path in `ensureSessionForThread` retire the previous session first. The
    // provider instance id is 1:1 with its driver kind, so instance equality is
    // also provider equality; an unknown instance id is not proof of ownership.
    const runtimeActiveSessionOwnsDesiredProvider =
      runtimeActiveSession !== undefined &&
      runtimeActiveSession.providerInstanceId !== undefined &&
      runtimeActiveSession.providerInstanceId === desiredModelSelection.instanceId;

    const deferClaudePermissionModeChange = (blockingTurnId: TurnId | undefined) =>
      Effect.gen(function* () {
        if (event.payload.manualFollowUpId !== undefined) {
          yield* releaseManualFollowUp();
          return;
        }
        if (event.payload.dispatchSource === "auto-nudge") {
          yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Claude Auto Nudge could not start",
            detail: "The active turn requires a different Claude permission mode.",
            turnId: blockingTurnId ?? null,
            createdAt: event.payload.createdAt,
          });
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.manual-follow-up.defer",
          commandId: CommandId.make(`provider:defer-claude:${event.eventId}`),
          threadId: event.payload.threadId,
          followUpId: ManualFollowUpId.make(event.payload.messageId),
          messageId: event.payload.messageId,
          dispatch: {
            modelSelection: desiredModelSelection,
            titleSeed: event.payload.titleSeed ?? thread.title,
            runtimeMode: event.payload.runtimeMode,
            interactionMode: event.payload.interactionMode,
            ...(event.payload.sourceProposedPlan !== undefined
              ? { sourceProposedPlan: event.payload.sourceProposedPlan }
              : {}),
          },
          createdAt: event.payload.createdAt,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Claude follow-up could not be queued",
            detail: formatFailureDetail(cause),
            turnId: blockingTurnId ?? null,
            createdAt: event.payload.createdAt,
            messageId: event.payload.messageId,
          }).pipe(Effect.asVoid),
        ),
      );

    const forkClaudeActiveSend = <A, E, R>(action: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const threadId = event.payload.threadId;
        const previous = claudeActiveSendAdmissions.get(threadId);
        const completed = yield* Deferred.make<void>();
        claudeActiveSendAdmissions.set(threadId, completed);
        const ordered =
          previous === undefined ? action : Deferred.await(previous).pipe(Effect.andThen(action));
        yield* ordered.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (claudeActiveSendAdmissions.get(threadId) === completed) {
                claudeActiveSendAdmissions.delete(threadId);
              }
            }).pipe(Effect.andThen(Deferred.succeed(completed, undefined))),
          ),
          Effect.forkScoped,
        );
      });

    const priorTurnId = event.payload.priorActiveTurnId;
    if (
      priorTurnId !== undefined &&
      (!runtimeActiveSessionOwnsDesiredProvider ||
        runtimeActiveSession?.status !== "running" ||
        runtimeActiveSession.activeTurnId !== priorTurnId)
    ) {
      yield* forkClaudeActiveSend(deferClaudePermissionModeChange(priorTurnId));
      return;
    }

    if (
      runtimeActiveSession?.status === "running" &&
      runtimeActiveSession.activeTurnId !== undefined &&
      runtimeActiveSessionOwnsDesiredProvider
    ) {
      const activeTurnId = runtimeActiveSession.activeTurnId;
      const normalizedInput = toNonEmptyProviderInput(message.text);
      const normalizedAttachments = message.attachments ?? [];

      if (!normalizedInput && normalizedAttachments.length === 0) {
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          detail: "Either input text or at least one attachment is required.",
          turnId: activeTurnId,
          createdAt: event.payload.createdAt,
        });
        yield* releaseManualFollowUp();
        return;
      }

      if (runtimeActiveSession.providerInstanceId === undefined) {
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          detail: `Active provider session '${runtimeActiveSession.threadId}' is missing a provider instance id.`,
          turnId: activeTurnId,
          createdAt: event.payload.createdAt,
        });
        yield* releaseManualFollowUp();
        return;
      }

      const capabilities = yield* providerService
        .getCapabilities(runtimeActiveSession.providerInstanceId)
        .pipe(
          Effect.map(Option.some),
          Effect.catchCause((cause) =>
            handleTurnStartFailure(cause).pipe(Effect.as(Option.none())),
          ),
        );
      if (Option.isNone(capabilities)) {
        return;
      }

      if (capabilities.value.liveSteer !== "supported") {
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.steer.failed",
          summary: "Provider steer queued",
          detail: retryableFollowUpDetail(),
          turnId: activeTurnId,
          createdAt: event.payload.createdAt,
          messageId: event.payload.messageId,
          retryableFollowUp: true,
          retryAfter: "active-turn",
        });
        yield* releaseManualFollowUp();
        return;
      }

      const recoverNoActiveTurnSteerAsStart = (cause: Cause.Cause<unknown>) =>
        Effect.gen(function* () {
          const observedAt = DateTime.formatIso(yield* DateTime.now);

          yield* appendProviderDiagnosticActivity({
            threadId: event.payload.threadId,
            kind: "runtime.warning",
            summary: "Active steer retried as next turn",
            detail:
              "Codex reported that the runtime active turn had already ended. Club Code cleared the active-turn pointer and submitted this message as the next turn, matching upstream Codex CLI/TUI active-turn race handling.",
            turnId: activeTurnId,
            createdAt: observedAt,
            payload: {
              provider: runtimeActiveSession.provider,
              method: "turn/steer",
              recovery: "turn-start-after-no-active-turn",
              messageId: event.payload.messageId,
              staleTurnId: activeTurnId,
            },
          });

          yield* setThreadSession({
            threadId: event.payload.threadId,
            session: {
              threadId: event.payload.threadId,
              status: "ready",
              providerName: runtimeActiveSession.provider,
              providerInstanceId: runtimeActiveSession.providerInstanceId,
              runtimeMode: runtimeActiveSession.runtimeMode ?? thread.runtimeMode,
              activeTurnId: null,
              lastError: null,
              updatedAt: observedAt,
            },
            createdAt: observedAt,
          });

          const sendTurnRequest = yield* buildSendTurnRequestForThread({
            threadId: event.payload.threadId,
            messageId: event.payload.messageId,
            messageText: message.text,
            ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
            ...(event.payload.modelSelection !== undefined
              ? { modelSelection: event.payload.modelSelection }
              : {}),
            interactionMode: event.payload.interactionMode,
            createdAt: observedAt,
            ...(project !== undefined ? { project } : {}),
            providerSessionResolution,
          });

          yield* providerService.sendTurn(sendTurnRequest).pipe(
            Effect.tap(() => acceptManualFollowUp()),
            Effect.tap((turn) =>
              markThreadRunningFromSendTurnResult({
                threadId: event.payload.threadId,
                turnId: turn.turnId,
                createdAt: observedAt,
              }),
            ),
          );
        }).pipe(
          Effect.catchCause((recoveryCause) =>
            Effect.logWarning("provider command reactor failed to recover no-active Codex steer", {
              threadId: event.payload.threadId,
              cause: Cause.pretty(recoveryCause),
              originalCause: Cause.pretty(cause),
            }).pipe(Effect.andThen(handleTurnStartFailure(cause))),
          ),
        );

      const steerActiveTurn = Effect.suspend(() =>
        providerService.steerTurn({
          threadId: event.payload.threadId,
          expectedTurnId: activeTurnId,
          ...(runtimeActiveSession.provider === "claudeAgent"
            ? {
                interactionMode: event.payload.interactionMode,
                runtimeMode: event.payload.runtimeMode,
              }
            : {}),
          ...(normalizedInput ? { input: normalizedInput } : {}),
          ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        }),
      ).pipe(
        Effect.tap(() => acceptManualFollowUp()),
        Effect.tap((turn) =>
          Effect.gen(function* () {
            const updatedAt = DateTime.formatIso(yield* DateTime.now);
            yield* setThreadSession({
              threadId: event.payload.threadId,
              session: {
                threadId: event.payload.threadId,
                status: "running",
                providerName: runtimeActiveSession.provider,
                providerInstanceId: runtimeActiveSession.providerInstanceId,
                runtimeMode: runtimeActiveSession.runtimeMode ?? thread.runtimeMode,
                activeTurnId: turn.turnId,
                lastError: null,
                updatedAt,
              },
              createdAt: updatedAt,
            });
            yield* appendProviderDiagnosticActivity({
              threadId: event.payload.threadId,
              kind: "runtime.warning",
              summary: "Turn start routed to active steer",
              detail: "The provider accepted the message as input to its active turn.",
              turnId: activeTurnId,
              createdAt: event.payload.createdAt,
              payload: {
                provider: runtimeActiveSession.provider,
                providerInstanceId: runtimeActiveSession.providerInstanceId,
                recovery: "turn-start-routed-to-active-steer",
                messageId: event.payload.messageId,
                activeTurnId,
              },
            });
          }),
        ),
        Effect.catchCause((cause) => {
          if (isClaudePermissionModeChangePending(cause)) {
            return deferClaudePermissionModeChange(activeTurnId);
          }
          if (isCodexNoActiveTurnToSteerFailure(cause)) {
            return runtimeActiveSession.provider === "claudeAgent"
              ? deferClaudePermissionModeChange(activeTurnId)
              : recoverNoActiveTurnSteerAsStart(cause);
          }
          const codexNonSteerableTurnKind = detectCodexNonSteerableTurnKind(cause);
          const unsupportedLiveSteer = isUnsupportedLiveSteerFailure(cause);
          const retryableFollowUp = codexNonSteerableTurnKind !== undefined || unsupportedLiveSteer;
          if (retryableFollowUp) {
            return appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.steer.failed",
              summary: "Provider steer queued",
              detail:
                codexNonSteerableTurnKind !== undefined
                  ? codexNonSteerableDetail(codexNonSteerableTurnKind)
                  : retryableFollowUpDetail(),
              turnId: activeTurnId,
              createdAt: event.payload.createdAt,
              messageId: event.payload.messageId,
              retryableFollowUp: true,
              retryAfter: "active-turn",
              ...(codexNonSteerableTurnKind !== undefined ? { codexNonSteerableTurnKind } : {}),
            }).pipe(Effect.ensuring(releaseManualFollowUp()));
          }
          return recoverTurnStartFailure(cause);
        }),
      );
      if (runtimeActiveSession.provider === "claudeAgent") {
        yield* forkClaudeActiveSend(
          Effect.gen(function* () {
            const currentThread = yield* resolveThread(event.payload.threadId);
            if (
              !currentThread ||
              currentThread.deletedAt !== null ||
              currentThread.session?.status === "stopped" ||
              currentThread.session?.status === "interrupted" ||
              currentThread.manualFollowUps.some(
                (item) => item.id !== event.payload.manualFollowUpId,
              )
            ) {
              return yield* deferClaudePermissionModeChange(activeTurnId);
            }
            return yield* steerActiveTurn;
          }).pipe(Effect.catchCause(recoverTurnStartFailure)),
        );
      } else {
        yield* steerActiveTurn.pipe(Effect.forkScoped);
      }
      return;
    }

    const sendTurnRequest = yield* buildSendTurnRequestForThread({
      threadId: event.payload.threadId,
      messageId: event.payload.messageId,
      messageText: message.text,
      ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
      ...(event.payload.modelSelection !== undefined
        ? { modelSelection: event.payload.modelSelection }
        : {}),
      interactionMode: event.payload.interactionMode,
      createdAt: event.payload.createdAt,
      thread,
      ...(project !== undefined ? { project } : {}),
      providerSessionResolution,
      ...(paidApiManualSendInstanceId !== undefined ? { paidApiManualSendInstanceId } : {}),
    }).pipe(
      Effect.map(Option.some),
      Effect.catchCause((cause) => handleTurnStartFailure(cause).pipe(Effect.as(Option.none()))),
    );

    if (Option.isNone(sendTurnRequest)) {
      return;
    }

    const recoverActiveCodexStartAsSteer = (activeTurnId: TurnId, cause: Cause.Cause<unknown>) => {
      const normalizedInput = toNonEmptyProviderInput(message.text);
      const normalizedAttachments = message.attachments ?? [];
      if (!normalizedInput && normalizedAttachments.length === 0) {
        return recoverTurnStartFailure(cause);
      }

      return Effect.gen(function* () {
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        const turn = yield* providerService
          .steerTurn({
            threadId: event.payload.threadId,
            expectedTurnId: activeTurnId,
            ...(normalizedInput ? { input: normalizedInput } : {}),
            ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
          })
          .pipe(
            Effect.tap(() => acceptManualFollowUp()),
            Effect.tap((turn) =>
              markThreadRunningFromSendTurnResult({
                threadId: event.payload.threadId,
                turnId: turn.turnId,
                createdAt: observedAt,
              }),
            ),
          );

        yield* appendProviderDiagnosticActivity({
          threadId: event.payload.threadId,
          kind: "runtime.warning",
          summary: "Turn start retried as active steer",
          detail:
            "Codex rejected a new turn because the provider daemon still had an active turn. Club Code retried the same message through the active turn's steering path, matching upstream Codex CLI/TUI pending-input behavior.",
          turnId: turn.turnId,
          createdAt: observedAt,
          payload: {
            provider: "codex",
            method: "turn/start",
            recovery: "turn-start-validation-routed-to-active-steer",
            messageId: event.payload.messageId,
            activeTurnId,
          },
        }).pipe(
          Effect.catchCause((diagnosticCause) =>
            Effect.logWarning("provider command reactor could not append active-steer recovery", {
              threadId: event.payload.threadId,
              activeTurnId,
              cause: Cause.pretty(diagnosticCause),
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((steerCause) => {
          if (isCodexNoActiveTurnToSteerFailure(steerCause)) {
            return recoverTurnStartFailure(cause);
          }
          const codexNonSteerableTurnKind = detectCodexNonSteerableTurnKind(steerCause);
          const unsupportedLiveSteer = isUnsupportedLiveSteerFailure(steerCause);
          const retryableFollowUp = codexNonSteerableTurnKind !== undefined || unsupportedLiveSteer;
          if (retryableFollowUp) {
            return appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.steer.failed",
              summary: "Provider steer queued",
              detail:
                codexNonSteerableTurnKind !== undefined
                  ? codexNonSteerableDetail(codexNonSteerableTurnKind)
                  : retryableFollowUpDetail(),
              turnId: activeTurnId,
              createdAt: event.payload.createdAt,
              messageId: event.payload.messageId,
              retryableFollowUp: true,
              retryAfter: "active-turn",
              ...(codexNonSteerableTurnKind !== undefined ? { codexNonSteerableTurnKind } : {}),
            }).pipe(Effect.ensuring(releaseManualFollowUp()), Effect.asVoid);
          }
          return recoverTurnStartFailure(steerCause);
        }),
      );
    };

    yield* providerService.sendTurn(sendTurnRequest.value).pipe(
      Effect.tap(() => acceptManualFollowUp()),
      Effect.tap((turn) =>
        markThreadRunningFromSendTurnResult({
          threadId: event.payload.threadId,
          turnId: turn.turnId,
          createdAt: event.payload.createdAt,
        }),
      ),
      Effect.catchCause((cause) => {
        if (isClaudePermissionModeChangePending(cause)) {
          return deferClaudePermissionModeChange(undefined);
        }
        const activeTurnId = detectCodexActiveTurnRunningStartFailure(cause);
        return activeTurnId !== undefined
          ? recoverActiveCodexStartAsSteer(activeTurnId, cause)
          : recoverTurnStartFailure(cause);
      }),
      Effect.forkScoped,
    );
  });

  const processTurnInterruptRequested = Effect.fn("processTurnInterruptRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const runtimeSession = yield* getProviderSessionForThread(event.payload.threadId);
    const hasSession =
      (thread.session && thread.session.status !== "stopped") ||
      (runtimeSession !== undefined && runtimeSession.status !== "closed");
    if (!hasSession) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.interrupt.failed",
        summary: "Provider turn interrupt failed",
        detail: "No active provider session is bound to this thread.",
        turnId: event.payload.turnId ?? null,
        createdAt: event.payload.createdAt,
      });
    }

    // Cafe persists the provider runtime turn id on the thread session once the
    // provider accepts a turn. Keep passing it through the interrupt boundary:
    // upstream Codex requires `turn/interrupt` to name the exact active turn id
    // and rejects session-only interrupts.
    const projectedTurnId = event.payload.turnId ?? thread.session?.activeTurnId ?? undefined;
    const runtimeActiveTurnId =
      runtimeSession?.status === "running" ? runtimeSession.activeTurnId : undefined;
    const activeTurnId = runtimeActiveTurnId ?? projectedTurnId;
    if (
      runtimeActiveTurnId !== undefined &&
      projectedTurnId !== undefined &&
      runtimeActiveTurnId !== projectedTurnId
    ) {
      if (runtimeSession?.provider === "claudeAgent") {
        return yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.interrupt.failed",
          summary: "Claude turn interrupt expired",
          detail: "Claude no longer owns the requested turn.",
          turnId: projectedTurnId,
          createdAt: event.payload.createdAt,
        });
      }
      if (runtimeSession && isChatOnlyProviderKind(runtimeSession.provider)) {
        return yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.interrupt.failed",
          summary: "Turn interrupt expired",
          detail: "The requested turn is no longer active.",
          turnId: projectedTurnId,
          createdAt: event.payload.createdAt,
        });
      }
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      yield* appendProviderDiagnosticActivity({
        threadId: event.payload.threadId,
        kind: "runtime.warning",
        summary: "Interrupt retargeted to provider active turn",
        detail:
          "Provider runtime reported a different active turn than the projection. Club Code used the provider-runtime turn id for the interrupt so Codex app-server receives the same target the upstream CLI/TUI would interrupt.",
        turnId: runtimeActiveTurnId,
        createdAt: observedAt,
        payload: {
          provider: runtimeSession?.provider,
          projectedTurnId,
          runtimeActiveTurnId,
          requestedAt: event.payload.createdAt,
        },
      });
    }

    const pauseAndSynchronizeCodexGoal = Effect.gen(function* () {
      const provider = runtimeSession?.provider ?? thread.session?.providerName;
      if (
        provider !== ProviderDriverKind.make("codex") ||
        providerService.getGoal === undefined ||
        providerService.setGoal === undefined
      ) {
        return;
      }

      // Codex TUI pauses an active goal when the user interrupts. The adapter
      // performs that provider-local operation before returning, but the
      // provider's final accounting notification can race the pause event and
      // leave Cafe's durable projection showing the older active state. Read
      // the authoritative goal after the interrupt, retry the pause once when
      // necessary, and bind the result back to the Cafe thread aggregate.
      const observedGoal = yield* providerService.getGoal({
        threadId: event.payload.threadId,
      });
      const synchronizedGoal =
        observedGoal?.status === "active"
          ? yield* providerService.setGoal({
              threadId: event.payload.threadId,
              status: "paused",
            })
          : observedGoal;
      const synchronizedAt = synchronizedGoal?.updatedAt ?? DateTime.formatIso(yield* DateTime.now);
      yield* orchestrationEngine.dispatch({
        type: "thread.goal.sync",
        commandId: CommandId.make(`provider-goal-interrupt-sync:${crypto.randomUUID()}`),
        threadId: event.payload.threadId,
        goal: synchronizedGoal,
        createdAt: synchronizedAt,
      });
    }).pipe(
      // Goal reconciliation must never turn an already-successful Stop into a
      // failed interrupt. Keep the terminal interruption barrier in force,
      // report only metadata in the work log, and retry from provider state on
      // the next session materialization.
      Effect.timeout("5 seconds"),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const observedAt = DateTime.formatIso(yield* DateTime.now);
          yield* Effect.logWarning("codex goal pause synchronization after interrupt failed", {
            threadId: event.payload.threadId,
            providerInstanceId:
              runtimeSession?.providerInstanceId ?? thread.session?.providerInstanceId ?? null,
            cause: Cause.pretty(cause),
          });
          yield* appendProviderDiagnosticActivity({
            threadId: event.payload.threadId,
            kind: "runtime.warning",
            summary: "Goal pause synchronization deferred",
            detail:
              "Codex accepted the turn interrupt, but Cafe Code could not immediately confirm the provider goal pause. The interrupted lifecycle barrier remains active, and provider goal state will be synchronized again when the session materializes.",
            turnId: activeTurnId ?? null,
            createdAt: observedAt,
            payload: {
              operation: "pause-goal-after-user-interrupt",
              retryOnSessionMaterialization: true,
            },
          });
        }),
      ),
    );

    yield* providerService
      .interruptTurn({
        threadId: event.payload.threadId,
        ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
      })
      .pipe(
        Effect.flatMap(() =>
          Effect.gen(function* () {
            const interruptedAt = DateTime.formatIso(yield* DateTime.now);
            yield* pauseAndSynchronizeCodexGoal;
            yield* appendProviderDiagnosticActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.interrupt.completed",
              summary: "Provider turn interrupt completed",
              detail:
                "Provider accepted the active turn interrupt. Cafe Code retained any uncommitted input without starting another turn; only an explicit send or interrupt-and-send action may release it.",
              turnId: activeTurnId ?? null,
              createdAt: interruptedAt,
              payload: {
                requestedAt: event.payload.createdAt,
              },
            });
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const failedAt = DateTime.formatIso(yield* DateTime.now);
            yield* appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.interrupt.failed",
              summary: "Provider turn interrupt failed",
              detail: formatFailureDetail(cause),
              turnId: activeTurnId ?? null,
              createdAt: failedAt,
            });
          }),
        ),
      );
  });

  const processTurnSteerRequested = Effect.fn("processTurnSteerRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-steer-requested" }>,
  ) {
    const acceptManualFollowUp = () => transitionManualFollowUpForEvent(event, "accepted");
    const releaseManualFollowUp = () => transitionManualFollowUpForEvent(event, "released");
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const project = yield* resolveProject(thread.projectId);
    const message = thread.messages.find((entry) => entry.id === event.payload.messageId);
    if (!message || message.role !== "user") {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: `User message '${event.payload.messageId}' was not found for steer request.`,
        turnId: thread.session?.activeTurnId ?? null,
        createdAt: event.payload.createdAt,
      }).pipe(Effect.ensuring(releaseManualFollowUp()));
    }
    const normalizedInput = toNonEmptyProviderInput(message.text);
    const normalizedAttachments = message.attachments ?? [];
    if (!normalizedInput && normalizedAttachments.length === 0) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: "Either input text or at least one attachment is required.",
        turnId: thread.session?.activeTurnId ?? null,
        createdAt: event.payload.createdAt,
      }).pipe(Effect.ensuring(releaseManualFollowUp()));
    }

    const providerSessionResolution = yield* resolveProviderSessionForThread(
      event.payload.threadId,
    );
    const runtimeActiveSession = providerSessionResolution.session;

    const retrySteerAsNextTurn = (input: {
      readonly summary: string;
      readonly detail: string;
      readonly staleTurnId: TurnId | null;
      readonly recovery: string;
      readonly provider?: string | undefined;
      readonly providerInstanceId?: OrchestrationSession["providerInstanceId"] | undefined;
      readonly runtimeMode?: RuntimeMode | undefined;
    }) =>
      Effect.gen(function* () {
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        const recoveryKey = [
          "stale-steer",
          event.payload.threadId,
          event.payload.messageId,
          input.recovery,
        ].join(":");
        if (yield* hasHandledStaleSteerRecoveryRecently(recoveryKey)) {
          return;
        }
        const recoveredProviderInstanceId =
          input.providerInstanceId ?? thread.session?.providerInstanceId;

        // `thread.turn-steer-requested` can be emitted while the projection
        // still believes a Codex turn is running, then restart/reconciliation
        // can clear that active turn before this reactor handles the command.
        // Upstream Codex TUI treats that as local active-turn reconciliation:
        // the typed input is still accepted and falls through to `turn/start`.
        // Keep that recovery here so a race between the renderer, projection,
        // and provider runtime never becomes a user-visible failed send.
        yield* appendProviderDiagnosticActivity({
          threadId: event.payload.threadId,
          kind: "runtime.warning",
          summary: input.summary,
          detail: input.detail,
          turnId: input.staleTurnId,
          createdAt: observedAt,
          payload: {
            ...(input.provider !== undefined ? { provider: input.provider } : {}),
            ...(input.providerInstanceId !== undefined
              ? { providerInstanceId: input.providerInstanceId }
              : {}),
            method: "turn/steer",
            recovery: input.recovery,
            messageId: event.payload.messageId,
            ...(input.staleTurnId !== null ? { staleTurnId: input.staleTurnId } : {}),
          },
        });

        yield* setThreadSession({
          threadId: event.payload.threadId,
          session: {
            threadId: event.payload.threadId,
            status: "ready",
            providerName: input.provider ?? thread.session?.providerName ?? null,
            ...(recoveredProviderInstanceId !== undefined
              ? { providerInstanceId: recoveredProviderInstanceId }
              : {}),
            runtimeMode: input.runtimeMode ?? thread.session?.runtimeMode ?? thread.runtimeMode,
            activeTurnId: null,
            lastError: null,
            updatedAt: observedAt,
          },
          createdAt: observedAt,
        });

        const sendTurnRequest = yield* buildSendTurnRequestForThread({
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
          messageText: message.text,
          attachments: normalizedAttachments,
          ...(thread.modelSelection !== undefined ? { modelSelection: thread.modelSelection } : {}),
          interactionMode: thread.interactionMode,
          createdAt: observedAt,
          thread,
          ...(project !== undefined ? { project } : {}),
          providerSessionResolution,
        });

        yield* providerService.sendTurn(sendTurnRequest).pipe(
          Effect.tap(() => acceptManualFollowUp()),
          Effect.tap((turn) =>
            markThreadRunningFromSendTurnResult({
              threadId: event.payload.threadId,
              turnId: turn.turnId,
              createdAt: observedAt,
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((recoveryCause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start failed",
            detail: `Automatic steer recovery failed: ${Cause.pretty(recoveryCause)}`,
            turnId: input.staleTurnId,
            createdAt: event.payload.createdAt,
            messageId: event.payload.messageId,
          }).pipe(Effect.ensuring(releaseManualFollowUp())),
        ),
      );

    const projectedSession = thread.session;
    const activeSession =
      runtimeActiveSession?.status === "running" && runtimeActiveSession.activeTurnId !== undefined
        ? ({
            threadId: event.payload.threadId,
            status: "running" as const,
            providerName: runtimeActiveSession.provider,
            providerInstanceId: runtimeActiveSession.providerInstanceId,
            runtimeMode: runtimeActiveSession.runtimeMode ?? thread.runtimeMode,
            activeTurnId: runtimeActiveSession.activeTurnId,
            lastError: null,
            updatedAt: event.payload.createdAt,
          } satisfies OrchestrationSession)
        : projectedSession?.status === "running"
          ? projectedSession
          : undefined;

    if (activeSession === undefined) {
      return yield* retrySteerAsNextTurn({
        summary: "Steer submitted as next turn",
        detail:
          "No active provider turn remained by the time Club Code processed this steer. Club Code submitted the same message as the next turn, matching upstream Codex CLI/TUI active-turn reconciliation.",
        staleTurnId: projectedSession?.activeTurnId ?? null,
        recovery: "turn-start-after-no-local-active-turn",
        provider: projectedSession?.providerName ?? undefined,
        providerInstanceId: projectedSession?.providerInstanceId ?? undefined,
        runtimeMode: projectedSession?.runtimeMode ?? undefined,
      });
    }

    if (!activeSession.activeTurnId) {
      return yield* retrySteerAsNextTurn({
        summary: "Steer submitted as next turn",
        detail:
          "The active provider session no longer had an active turn id. Club Code submitted the same message as the next turn, matching upstream Codex CLI/TUI active-turn reconciliation.",
        staleTurnId: null,
        recovery: "turn-start-after-missing-active-turn-id",
        provider: activeSession.providerName ?? undefined,
        providerInstanceId: activeSession.providerInstanceId ?? undefined,
        runtimeMode: activeSession.runtimeMode,
      });
    }
    const providerInstanceId = activeSession.providerInstanceId;
    if (providerInstanceId === undefined) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: "The active provider session is missing a provider instance id.",
        turnId: activeSession.activeTurnId,
        createdAt: event.payload.createdAt,
      }).pipe(Effect.ensuring(releaseManualFollowUp()));
    }
    const activeSessionUsesDurableProjection =
      runtimeActiveSession === undefined && activeSession === projectedSession;
    // Remote inventory masks transport failures as an empty list. When the
    // durable projection is the only running-session evidence, it is enough to
    // attempt the steer. The provider's authoritative steer operation will
    // still reject an unsupported or stale active turn, and the recovery below
    // preserves the follow-up. Do not strand accepted input on a second
    // diagnostic RPC to the same busy daemon.
    const liveSteer = activeSessionUsesDurableProjection
      ? Option.some("supported" as const)
      : yield* providerService.getCapabilities(providerInstanceId).pipe(
          Effect.map((capabilities) => Option.some(capabilities.liveSteer)),
          Effect.catchCause((cause) =>
            appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.steer.failed",
              summary: "Provider steer failed",
              detail: formatFailureDetail(cause),
              turnId: activeSession.activeTurnId,
              createdAt: event.payload.createdAt,
              messageId: event.payload.messageId,
            }).pipe(Effect.ensuring(releaseManualFollowUp()), Effect.as(Option.none())),
          ),
        );
    if (Option.isNone(liveSteer)) {
      return;
    }
    if (liveSteer.value !== "supported") {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: retryableFollowUpDetail(),
        turnId: activeSession.activeTurnId,
        createdAt: event.payload.createdAt,
        messageId: event.payload.messageId,
        retryableFollowUp: true,
        retryAfter: "active-turn",
      }).pipe(Effect.ensuring(releaseManualFollowUp()));
    }

    const recoverStaleCodexSteerAsTurnStart = (cause: Cause.Cause<ProviderServiceError>) =>
      Effect.gen(function* () {
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        const staleTurnId = activeSession.activeTurnId;
        const recoveryKey = [
          "codex-no-active-turn",
          event.payload.threadId,
          event.payload.messageId,
          staleTurnId,
        ].join(":");
        if (yield* hasHandledStaleSteerRecoveryRecently(recoveryKey)) {
          return;
        }

        // Upstream Codex TUI handles this exact app-server race in
        // `active_turn_steer_race`: if `turn/steer` says there is no active
        // turn, it clears the cached active turn and immediately falls through
        // to `turn/start` with the same user input. Cafe must do the same at the
        // server boundary so the renderer never has to surface a recoverable
        // provider race as a failed send.
        yield* appendProviderDiagnosticActivity({
          threadId: event.payload.threadId,
          kind: "runtime.warning",
          summary: "Steer retried as next turn",
          detail:
            "Codex reported that the cached active turn had already ended. Club Code cleared the stale active-turn pointer and submitted this message as the next turn, matching upstream Codex CLI/TUI active-turn race handling.",
          turnId: staleTurnId,
          createdAt: observedAt,
          payload: {
            provider: "codex",
            method: "turn/steer",
            recovery: "turn-start-after-no-active-turn",
            messageId: event.payload.messageId,
            staleTurnId,
          },
        });

        yield* setThreadSession({
          threadId: event.payload.threadId,
          session: {
            ...activeSession,
            status: "ready",
            activeTurnId: null,
            lastError: null,
            updatedAt: observedAt,
          },
          createdAt: observedAt,
        });

        const sendTurnRequest = yield* buildSendTurnRequestForThread({
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
          messageText: message.text,
          attachments: normalizedAttachments,
          ...(thread.modelSelection !== undefined ? { modelSelection: thread.modelSelection } : {}),
          interactionMode: thread.interactionMode,
          createdAt: observedAt,
          thread,
          ...(project !== undefined ? { project } : {}),
        });

        yield* providerService.sendTurn(sendTurnRequest).pipe(
          Effect.tap(() => acceptManualFollowUp()),
          Effect.tap((turn) =>
            markThreadRunningFromSendTurnResult({
              threadId: event.payload.threadId,
              turnId: turn.turnId,
              createdAt: observedAt,
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((recoveryCause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start failed",
            detail: `Automatic stale Codex steer recovery failed after ${formatFailureDetail(cause)}: ${Cause.pretty(recoveryCause)}`,
            turnId: activeSession.activeTurnId,
            createdAt: event.payload.createdAt,
            messageId: event.payload.messageId,
          }).pipe(Effect.ensuring(releaseManualFollowUp())),
        ),
      );

    // Codex app-server's `turn/steer` is intentionally not a second
    // `turn/start`: upstream requires the expected active turn id, rejects
    // mismatches, does not accept turn-level overrides, and does not emit a new
    // `turn/started` notification. Keep this operation separate so a follow-up
    // typed during an active turn cannot violate Codex's one-active-turn
    // invariant by starting another turn.
    yield* providerService
      .steerTurn({
        threadId: event.payload.threadId,
        expectedTurnId: activeSession.activeTurnId,
        ...(normalizedInput ? { input: normalizedInput } : {}),
        ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      })
      .pipe(
        Effect.tap(() => acceptManualFollowUp()),
        Effect.catchCause((cause) => {
          if (isCodexNoActiveTurnToSteerFailure(cause)) {
            return recoverStaleCodexSteerAsTurnStart(cause);
          }
          const codexNonSteerableTurnKind = detectCodexNonSteerableTurnKind(cause);
          const unsupportedLiveSteer = isUnsupportedLiveSteerFailure(cause);
          const retryableFollowUp = codexNonSteerableTurnKind !== undefined || unsupportedLiveSteer;
          return appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.steer.failed",
            summary: "Provider steer failed",
            detail:
              codexNonSteerableTurnKind !== undefined
                ? codexNonSteerableDetail(codexNonSteerableTurnKind)
                : unsupportedLiveSteer
                  ? retryableFollowUpDetail()
                  : formatFailureDetail(cause),
            turnId: thread.session?.activeTurnId ?? null,
            createdAt: event.payload.createdAt,
            messageId: event.payload.messageId,
            ...(retryableFollowUp
              ? {
                  retryableFollowUp: true,
                  retryAfter: "active-turn" as const,
                  ...(codexNonSteerableTurnKind !== undefined ? { codexNonSteerableTurnKind } : {}),
                }
              : {}),
          }).pipe(Effect.ensuring(releaseManualFollowUp()));
        }),
        Effect.forkScoped,
      );
  });

  const processApprovalResponseRequested = Effect.fn("processApprovalResponseRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const hasSession = thread.session && thread.session.status !== "stopped";
    if (!hasSession) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        detail: "No active provider session is bound to this thread.",
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.requestId,
      });
    }

    yield* providerService
      .respondToRequest({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
        decision: event.payload.decision,
      })
      .pipe(
        Effect.catchCause((cause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.approval.respond.failed",
            summary: "Provider approval response failed",
            detail: isUnknownPendingApprovalRequestError(cause)
              ? stalePendingRequestDetail("approval", event.payload.requestId)
              : Cause.pretty(cause),
            turnId: null,
            createdAt: event.payload.createdAt,
            requestId: event.payload.requestId,
          }),
        ),
      );
  });

  const processUserInputResponseRequested = Effect.fn("processUserInputResponseRequested")(
    function* (
      event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
    ) {
      const thread = yield* resolveThread(event.payload.threadId);
      if (!thread) {
        return;
      }
      const hasSession = thread.session && thread.session.status !== "stopped";
      if (!hasSession) {
        return yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.user-input.respond.failed",
          summary: "Provider user input response failed",
          detail: "No active provider session is bound to this thread.",
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
        });
      }

      yield* providerService
        .respondToUserInput({
          threadId: event.payload.threadId,
          requestId: event.payload.requestId,
          answers: event.payload.answers,
        })
        .pipe(
          Effect.catchCause((cause) =>
            appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.user-input.respond.failed",
              summary: "Provider user input response failed",
              detail: isUnknownPendingUserInputRequestError(cause)
                ? stalePendingRequestDetail("user-input", event.payload.requestId)
                : Cause.pretty(cause),
              turnId: null,
              createdAt: event.payload.createdAt,
              requestId: event.payload.requestId,
            }),
          ),
        );
    },
  );

  const processSessionStopRequested = Effect.fn("processSessionStopRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.session-stop-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }

    const now = event.payload.createdAt;
    if (thread.session && thread.session.status !== "stopped") {
      yield* providerService.stopSession({ threadId: thread.id });
    }

    yield* setThreadSession({
      threadId: thread.id,
      session: {
        threadId: thread.id,
        status: "stopped",
        providerName: thread.session?.providerName ?? null,
        ...(thread.session?.providerInstanceId !== undefined
          ? { providerInstanceId: thread.session.providerInstanceId }
          : {}),
        runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        activeTurnId: null,
        lastError: thread.session?.lastError ?? null,
        updatedAt: now,
      },
      createdAt: now,
    });
  });

  const appendGoalOperationFailure = (input: {
    readonly threadId: ThreadId;
    readonly operation: "set" | "clear" | "replace";
    readonly createdAt: string;
    readonly unsupported?: boolean;
  }) =>
    appendProviderFailureActivity({
      threadId: input.threadId,
      kind: `provider.goal.${input.operation}.failed`,
      summary:
        input.operation === "clear"
          ? "Goal was not cleared"
          : input.operation === "replace"
            ? "Goal replacement was not completed"
            : "Goal update was not applied",
      detail:
        input.unsupported === true
          ? "This provider does not expose Codex-compatible durable goal controls."
          : input.operation === "replace"
            ? "The provider did not complete the ordered clear-and-create replacement. The synchronized goal state will follow the provider's authoritative notifications."
            : "The provider did not apply the goal operation. The previously synchronized goal state was left unchanged.",
      turnId: null,
      createdAt: input.createdAt,
    });

  const requireGoalServiceForThread = Effect.fn("requireGoalServiceForThread")(function* (
    thread: OrchestrationThread,
    createdAt: string,
  ) {
    const instanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
    const capabilities = yield* providerService.getCapabilities(instanceId);
    if (
      capabilities.threadGoals !== "supported" ||
      providerService.getGoal === undefined ||
      providerService.setGoal === undefined ||
      providerService.clearGoal === undefined
    ) {
      return null;
    }
    yield* ensureSessionForThread(thread.id, createdAt, { thread });
    return {
      getGoal: providerService.getGoal,
      setGoal: providerService.setGoal,
      clearGoal: providerService.clearGoal,
    };
  });

  const processGoalSetRequested = Effect.fn("processGoalSetRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-set-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const goalService = yield* requireGoalServiceForThread(thread, event.payload.createdAt);
    if (goalService === null) {
      yield* appendGoalOperationFailure({
        threadId: thread.id,
        operation: "set",
        createdAt: event.payload.createdAt,
        unsupported: true,
      });
      return;
    }
    const replaceExisting = event.payload.replaceExisting === true;
    const applyGoalUpdate = Effect.gen(function* () {
      const goalSetInput = replaceExisting
        ? yield* goalService.clearGoal({ threadId: thread.id }).pipe(
            Effect.as({
              threadId: thread.id,
              objective: event.payload.objective!,
              status: "active" as const,
              tokenBudget: null,
            }),
          )
        : {
            threadId: thread.id,
            ...(event.payload.objective !== undefined
              ? { objective: event.payload.objective }
              : {}),
            ...(event.payload.status !== undefined ? { status: event.payload.status } : {}),
            ...(event.payload.tokenBudget !== undefined
              ? { tokenBudget: event.payload.tokenBudget }
              : {}),
          };
      return yield* goalService.setGoal(goalSetInput);
    });
    yield* applyGoalUpdate.pipe(
      Effect.flatMap((goal) =>
        orchestrationEngine.dispatch({
          type: "thread.goal.sync",
          commandId: CommandId.make(`provider-goal-set:${event.eventId}`),
          threadId: thread.id,
          goal,
          createdAt: goal.updatedAt,
        }),
      ),
      Effect.catchCause(() =>
        appendGoalOperationFailure({
          threadId: thread.id,
          operation: replaceExisting ? "replace" : "set",
          createdAt: event.payload.createdAt,
        }),
      ),
    );
  });

  const processGoalClearRequested = Effect.fn("processGoalClearRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-clear-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const goalService = yield* requireGoalServiceForThread(thread, event.payload.createdAt);
    if (goalService === null) {
      yield* appendGoalOperationFailure({
        threadId: thread.id,
        operation: "clear",
        createdAt: event.payload.createdAt,
        unsupported: true,
      });
      return;
    }
    yield* goalService.clearGoal({ threadId: thread.id }).pipe(
      Effect.flatMap(() =>
        orchestrationEngine.dispatch({
          type: "thread.goal.sync",
          commandId: CommandId.make(`provider-goal-clear:${event.eventId}`),
          threadId: thread.id,
          goal: null,
          createdAt: event.payload.createdAt,
        }),
      ),
      Effect.catchCause(() =>
        appendGoalOperationFailure({
          threadId: thread.id,
          operation: "clear",
          createdAt: event.payload.createdAt,
        }),
      ),
    );
  });

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (
    event: ProviderIntentEvent,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration.event_type": event.type,
      "orchestration.thread_id": event.payload.threadId,
      ...(event.commandId ? { "orchestration.command_id": event.commandId } : {}),
    });
    yield* increment(orchestrationEventsProcessedTotal, {
      eventType: event.type,
    });
    switch (event.type) {
      case "thread.runtime-mode-set": {
        const thread = yield* resolveThread(event.payload.threadId);
        if (!thread?.session || thread.session.status === "stopped") {
          return;
        }
        const project = yield* resolveProject(thread.projectId);
        const cachedModelSelection = threadModelSelections.get(event.payload.threadId);
        yield* ensureSessionForThread(event.payload.threadId, event.occurredAt, {
          ...(cachedModelSelection !== undefined ? { modelSelection: cachedModelSelection } : {}),
          thread,
          ...(project !== undefined ? { project } : {}),
        });
        return;
      }
      case "thread.turn-start-requested":
        yield* processTurnStartRequested(event);
        return;
      case "thread.turn-interrupt-requested":
        yield* processTurnInterruptRequested(event);
        return;
      case "thread.turn-steer-requested":
        yield* processTurnSteerRequested(event);
        return;
      case "thread.approval-response-requested":
        yield* processApprovalResponseRequested(event);
        return;
      case "thread.user-input-response-requested":
        yield* processUserInputResponseRequested(event);
        return;
      case "thread.session-stop-requested":
        yield* processSessionStopRequested(event);
        return;
      case "thread.goal-set-requested":
        yield* processGoalSetRequested(event);
        return;
      case "thread.goal-clear-requested":
        yield* processGoalClearRequested(event);
        return;
    }
  });

  const processDomainEventSafely = (event: ProviderIntentEvent) =>
    processDomainEvent(event).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("provider command reactor failed to process event", {
          eventType: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker = yield* makeDrainableWorker(processDomainEventSafely, {
    name: "provider-command-reactor",
  });

  const start: ProviderCommandReactorShape["start"] = Effect.fn("start")(function* () {
    const processEvent = Effect.fn("processEvent")(function* (event: OrchestrationEvent) {
      if (
        event.type === "thread.runtime-mode-set" ||
        event.type === "thread.turn-start-requested" ||
        event.type === "thread.turn-interrupt-requested" ||
        event.type === "thread.turn-steer-requested" ||
        event.type === "thread.approval-response-requested" ||
        event.type === "thread.user-input-response-requested" ||
        event.type === "thread.session-stop-requested" ||
        event.type === "thread.goal-set-requested" ||
        event.type === "thread.goal-clear-requested"
      ) {
        return yield* worker.enqueue(event);
      }
    });

    // The engine PubSub is intentionally hot and does not replay. Subscribe
    // before any startup reconciliation can block so a renderer command that
    // arrives while recovery is reading provider state cannot be durably
    // accepted and then missed by the provider-command boundary.
    yield* Effect.forkScoped(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, processEvent),
    );
    yield* Effect.yieldNow;

    yield* recoverInterruptedTurnStartsOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "provider command reactor failed to clear interrupted turn starts after restart",
          { cause: Cause.pretty(cause) },
        ),
      ),
    );
    yield* reconcileManualFollowUpHandoffsOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "provider command reactor failed to reconcile manual follow-up handoffs after restart",
          { cause: Cause.pretty(cause) },
        ),
      ),
    );
    yield* recoverPostTerminalStaleSteerMessagesOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "provider command reactor failed to recover post-terminal stale steers after restart",
          { cause: Cause.pretty(cause) },
        ),
      ),
    );
    yield* resumeActiveCodexGoalsOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to resume active goals", {
          cause: Cause.pretty(cause),
        }),
      ),
    );

    yield* recoverOrphanedRunningTurnsOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to continue orphaned turns", {
          cause: Cause.pretty(cause),
        }),
      ),
    );

    // Bounded re-run of the inventory-dependent repairs when the daemon could
    // not answer at boot. Forked so startup readiness is not delayed; each
    // pass is idempotent (deterministic command ids, projection re-checked).
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        for (let attempt = 1; attempt <= STARTUP_REPAIR_RETRY_LIMIT; attempt += 1) {
          if (!(yield* Ref.get(startupInventoryUnavailableRef))) {
            return;
          }
          yield* Effect.sleep(STARTUP_REPAIR_RETRY_DELAY);
          yield* Ref.set(startupInventoryUnavailableRef, false);
          yield* Effect.logInfo("provider.restart-recovery.retry", { attempt });
          yield* recoverInterruptedTurnStartsOnStartup().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "provider command reactor failed to clear interrupted turn starts on retry",
                { attempt, cause: Cause.pretty(cause) },
              ),
            ),
          );
          yield* recoverOrphanedRunningTurnsOnStartup().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "provider command reactor failed to continue orphaned turns on retry",
                {
                  attempt,
                  cause: Cause.pretty(cause),
                },
              ),
            ),
          );
        }
      }),
    );
  });

  return {
    start,
    drain: worker.drain,
  } satisfies ProviderCommandReactorShape;
});

export const ProviderCommandReactorLive = Layer.effect(ProviderCommandReactor, make);
