import {
  type ApprovalRequestId,
  DEFAULT_MODEL,
  defaultInstanceIdForDriver,
  GROK_API_DRIVER_KIND,
  type EnvironmentId,
  type DesktopRendererDebugSnapshot,
  CommandId,
  type ManualFollowUpActivationMode,
  type ManualFollowUpId,
  MessageId,
  type ModelSelection,
  type ProjectId,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  type ServerProvider,
  type ScopedThreadRef,
  type ThreadId,
  THREAD_AUTO_NUDGE_PROMPT_MAX_CHARS,
  type ThreadAutoNudgeConfig,
  type TurnId,
  OrchestrationThreadActivity,
  ProviderInteractionMode,
  ProviderDriverKind,
  RuntimeMode,
  type UploadChatAttachment as OrchestrationUploadChatAttachment,
} from "@cafecode/contracts";
import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@cafecode/client-runtime";
import { needsSupervisedChatMode } from "../providerInstances";
import {
  applyClaudePromptEffortPrefix,
  createModelSelection,
  resolvePromptInjectedEffort,
} from "@cafecode/shared/model";
import {
  CODEX_AUTO_COMPACT_POLICY_SOURCE,
  CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT,
  CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_SCOPE,
} from "@cafecode/shared/codexCompaction";
import { truncate } from "@cafecode/shared/String";
import { Debouncer } from "@tanstack/react-pacer";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useShallow } from "zustand/react/shallow";
import { useGitStatus } from "~/lib/gitStatusState";
import { useDesktopDebugEnabled } from "~/lib/desktopDebugState";
import { deriveGenerationRate, formatTokensPerSecond } from "~/lib/generationRate";
import { readPrimaryEnvironmentDescriptor, usePrimaryEnvironmentId } from "../environments/primary";
import { readEnvironmentApi } from "../environmentApi";
import { isElectron } from "../env";
import { readLocalApi } from "../localApi";
import { buildEphemeralBrowserDispatchPrompt } from "../embeddedBrowserChatHandoff";
import { buildDeepResearchPrompt } from "../deepResearch";
import { parseDiffRouteSearch, stripDiffSearchParams } from "../diffRouteSearch";
import {
  collapseExpandedComposerCursor,
  parseStandaloneComposerGoalCommand,
  parseStandaloneComposerSlashCommand,
} from "../composer-logic";
import {
  deriveCompletionDividerAfterEntryId,
  derivePendingApprovals,
  derivePendingUserInputs,
  derivePhase,
  deriveTimelineEntries,
  deriveHistoricalWorkLogSummaries,
  deriveActiveWorkStartedAt,
  deriveActivePlanState,
  findSidebarProposedPlan,
  findLatestProposedPlan,
  deriveWorkLogEntries,
  hasActionableProposedPlan,
  hasToolActivityForTurn,
  isLatestTurnSettled,
  formatElapsed,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import {
  buildPendingUserInputAnswers,
  derivePendingUserInputProgress,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../pendingUserInput";
import {
  selectProjectsAcrossEnvironments,
  selectEnvironmentState,
  selectThreadByRef,
  selectThreadShellsAcrossEnvironments,
  selectThreadsAcrossEnvironments,
  useStore,
} from "../store";
import { createProjectSelectorByRef, createThreadSelectorByRef } from "../storeSelectors";
import { type RightPanelTab, useUiStateStore } from "../uiStateStore";
import { deriveWorkflowProjection } from "../workflowProjection";
import {
  buildPlanImplementationThreadTitle,
  buildPlanImplementationPrompt,
  resolvePlanFollowUpSubmission,
} from "../proposedPlan";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ChatMessage,
  type SessionPhase,
  type Thread,
  type ThreadManualFollowUp,
  type TurnDiffSummary,
} from "../types";
import { useTheme } from "../hooks/useTheme";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { buildTemporaryWorktreeBranchName } from "@cafecode/shared/git";
import { useHasOnScreenKeyboard, useIsMobile, useMediaQuery } from "../hooks/useMediaQuery";
import { BranchToolbar } from "./BranchToolbar";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import PlanSidebar from "./PlanSidebar";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "./ui/toast";
import {
  newCommandId,
  newDraftId,
  newManualFollowUpId,
  newMessageId,
  newThreadId,
} from "~/lib/utils";
import { getProviderModelCapabilities, resolveSelectableProvider } from "../providerModels";
import { useSettings, useUpdateSettings } from "../hooks/useSettings";
import { resolveAppModelSelectionForInstance } from "../modelSelection";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "../logicalProject";
import { buildDraftThreadRouteParams } from "../threadRoutes";
import {
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  useComposerDraftStore,
  type DraftId,
} from "../composerDraftStore";
import {
  ChatComposer,
  type ChatComposerHandle,
  type FollowUpQueueViewItem,
  type SteeringFollowUpViewItem,
} from "./chat/ChatComposer";
import {
  appendOperatorFollowUp,
  canAutomaticallyActivateQueuedFollowUp,
  canActivateRunningQueuedFollowUp,
  canAutoStartQueuedFollowUpTurn,
  canExpandQueuedFollowUpText,
  canStartQueuedFollowUpTurn,
  collectRetainedFollowUpThreadTargets,
  decideQueuedFollowUpAction,
  decideFollowUpDelivery,
  followUpQueueStateKey,
  hasQueuedFollowUpDispatchBeenObserved,
  isQueuedFollowUpHead,
  isLiveSteerAvailableForThread,
  previewQueuedFollowUpText,
  queuedFollowUpActionLabel,
  queuedFollowUpActionTitle,
  readRetryableSteerFailurePayload,
  rekeyQueuedFollowUpsForActiveThread,
  releaseQueuedFollowUpDispatchClaim,
  selectQueuedFollowUpDispatchCandidate,
  shouldRetainLocalFollowUpShadow,
  shouldQueueDuringProviderHandoff,
  shouldQueueOperatorFollowUp,
  tryClaimQueuedFollowUpDispatch,
  visibleQueuedManualFollowUps,
} from "./chat/followUpQueue";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import { WorkspaceObservatory } from "./WorkspaceObservatory";
import { MessagesTimeline } from "./chat/MessagesTimeline";
import { ProjectTelemetryGraph } from "./chat/ProjectTelemetryGraph";
import {
  isTimelineScrolledToEnd,
  shouldPreserveTimelineScrollReviewIntent,
} from "./chat/MessagesTimeline.helpers";
import { ChatHeader } from "./chat/ChatHeader";
import { AutoNudgeControl } from "./chat/AutoNudgeControl";
import { IdleThreadGuardControl } from "./chat/IdleThreadGuardControl";
import { type ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import {
  ThreadGoalDialog,
  type ThreadGoalDialogMode,
  type ThreadGoalSetPatch,
} from "./chat/ThreadGoalControl";
import { NoActiveThreadState } from "./NoActiveThreadState";
import { ChatMediaOverlay } from "./chat/ChatMediaOverlay";
import { useAmbientVideoWorkspace } from "./ambient/AmbientVideoWorkspace";
import { resolveEffectiveEnvMode, resolveEnvironmentOptionLabel } from "./BranchToolbar.logic";
import { ProviderStatusBanner } from "./chat/ProviderStatusBanner";
import { ThreadErrorBanner } from "./chat/ThreadErrorBanner";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import {
  buildLocalDraftThread,
  collectUserMessageBlobPreviewUrls,
  createLocalDispatchSnapshot,
  deriveComposerSendState,
  hasServerAcknowledgedLocalDispatch,
  type LocalDispatchSnapshot,
  PullRequestDialogState,
  cloneComposerImageForRetry,
  deriveLockedProvider,
  mergePendingSteerSnapshotsForInterruptedTurn,
  readFileAsDataUrl,
  resolveFollowUpQueuePhase,
  resolveSendEnvMode,
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
  shouldResolvePendingSteerDispatch,
  shouldPinTimelineToEndForLocalMessage,
  shouldWriteThreadErrorToCurrentServerThread,
  waitForStartedServerThread,
} from "./ChatView.logic";
import {
  type AutoNudgeMode,
  autoNudgeTerminalTurnKey as buildAutoNudgeTerminalTurnKey,
  canDispatchAutoNudge,
  canScheduleAutoNudge,
  consumeAutoNudgeTerminalForManualActivity,
  getAutoNudgeTurnLedger,
  normalizeAutoNudgeBuiltInPrompt,
} from "../autoNudger";
import { manualFollowUpPriorityStore } from "../manualFollowUpPriorityStore";
import { resolveUiLanguage } from "../uiLocalization";
import {
  getConfirmedAutoNudgeArming,
  useAutoNudgeSuppressedState,
} from "../confirmedAutoNudgeArming";
import { useComposerHandleContext } from "../composerHandleContext";
import {
  useServerAvailableEditors,
  useServerConfig,
  useServerKeybindings,
  useServerTerminal,
} from "~/rpc/serverState";
import {
  describeSendFailureMessage,
  isActiveTurnStartConflict,
  isIndeterminateTransportError,
  sanitizeThreadErrorMessage,
} from "~/rpc/transportError";
import { retainThreadDetailSubscription } from "../environments/runtime/service";
import {
  hasSavedEnvironmentRegistryHydrated,
  listSavedEnvironmentRecords,
} from "../environments/runtime";
import { RightPanelSheet } from "./RightPanelSheet";
import { deriveDebugWaitReasons } from "./chat/debugWaitReasons";
import {
  summarizeTimelineScrollMetrics,
  type TimelineScrollDebugEvent,
  type TimelineScrollDebugEventInput,
  type TimelineScrollDebugSnapshot,
} from "./chat/timelineScrollDebug";
import {
  buildVersionMismatchDismissalKey,
  dismissVersionMismatch,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
} from "../versionSkew";

const IMAGE_ONLY_BOOTSTRAP_PROMPT =
  "[User attached one or more images without additional text. Respond using the conversation context and the attached image(s).]";
const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
const EMPTY_PROPOSED_PLANS: Thread["proposedPlans"] = [];
const EMPTY_MANUAL_FOLLOW_UPS: readonly ThreadManualFollowUp[] = [];
const EMPTY_BOOLEAN_RECORD: Readonly<Record<string, boolean>> = {};

interface AutoNudgeForegroundDispatchAuthority {
  readonly contextKey: string;
  readonly terminalTurnKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly authorityRevision: ThreadAutoNudgeConfig["authorityRevision"];
  readonly completedTurnId: TurnId;
}

interface AutoNudgeConfigureValues {
  readonly mode: AutoNudgeMode;
  readonly prompt: string;
  readonly backgroundContinuation: boolean;
  readonly maxRounds: ThreadAutoNudgeConfig["maxRounds"];
}

type AutoNudgeClearBlocker = "configuration-pending" | "environment-unavailable" | "thread-enabled";

function autoNudgeClearBlockerDescription(blocker: AutoNudgeClearBlocker): string {
  return blocker === "configuration-pending"
    ? "A thread configuration command is still settling. Keep Emergency Stop all active and retry after the server has acknowledged it."
    : blocker === "environment-unavailable"
      ? "At least one known environment is disconnected or still hydrating. Keep Emergency Stop all active, reconnect it, and retry after every thread can be confirmed Off."
      : "One or more known threads still project Auto Nudge as enabled. Keep Emergency Stop all active and retry after every thread shows Off.";
}

function providerAccountCanAcceptTurn(provider: ServerProvider | null): boolean {
  const snapshot = provider?.accountRateLimits?.rateLimits;
  if (!snapshot) return true;
  if (snapshot.rateLimitReachedType || snapshot.spendControlReached) return false;
  if (
    (snapshot.primary?.usedPercent ?? 0) >= 100 ||
    (snapshot.secondary?.usedPercent ?? 0) >= 100
  ) {
    return false;
  }
  const credits = snapshot.credits;
  return credits === undefined || credits === null || credits.unlimited || credits.hasCredits;
}
const DEBUG_SNAPSHOT_VERSION = 11;
const DEBUG_TEXT_PREVIEW_LIMIT = 120;
const DEBUG_JSON_PREVIEW_LIMIT = 600;
const DEBUG_RECENT_MESSAGE_LIMIT = 6;
const DEBUG_RECENT_ACTIVITY_LIMIT = 10;
const DEBUG_RECENT_RUNTIME_EVENT_LIMIT = 6;
const DEBUG_PROVIDER_CONTINUATION_SIGNAL_LIMIT = 8;
const DEBUG_PROVIDER_COMPLETION_BOUNDARY_LIMIT = 8;
const DEBUG_INTERESTING_THREAD_LIMIT = 16;
const DEBUG_THREAD_DETAIL_MESSAGE_LIMIT = 2_000;
const DEBUG_THREAD_DETAIL_ACTIVITY_LIMIT = 500;
const DEBUG_RENDERER_HEARTBEAT_INTERVAL_MS = 5_000;
const DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS = 250;
const DEBUG_LARGE_THREAD_TEXT_CHARS = 1_000_000;
const DEBUG_LARGE_ACTIVITY_PAYLOAD_CHARS = 1_000_000;
const DEBUG_TIMELINE_SCROLL_EVENT_LIMIT = 300;
const TIMELINE_USER_SCROLL_INTENT_SETTLE_MS = 250;
const DEBUG_SECRET_REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bnpm_[A-Za-z0-9]{8,}\b/g, "npm_[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "sk-[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, "gh[redacted]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, "xox[redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g, "Bearer [redacted]"],
];

interface ThreadGoalDialogRequest {
  readonly open: boolean;
  readonly revision: number;
  readonly mode: ThreadGoalDialogMode;
  readonly seedObjective: string | null;
  readonly confirmReplacement: boolean;
}

const CLOSED_THREAD_GOAL_DIALOG: ThreadGoalDialogRequest = {
  open: false,
  revision: 0,
  mode: "summary",
  seedObjective: null,
  confirmReplacement: false,
};

function redactDebugSecrets(value: string): string {
  let redacted = value;
  for (const [pattern, replacement] of DEBUG_SECRET_REDACTIONS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

function truncateDebugText(value: string, limit = DEBUG_TEXT_PREVIEW_LIMIT): string {
  const redacted = redactDebugSecrets(value);
  if (redacted.length <= limit) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(0, limit - 1))}…`;
}

function stringifyDebugPreview(value: unknown, limit = DEBUG_JSON_PREVIEW_LIMIT): string {
  try {
    return truncateDebugText(JSON.stringify(value), limit);
  } catch {
    return "[unserializable]";
  }
}

function payloadKeys(payload: unknown): readonly string[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return [];
  }
  return Object.keys(payload).toSorted();
}

function readDebugRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readDebugNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readDebugBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function readDebugString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function summarizeDebugContextWindowUsagePayload(payloadValue: unknown) {
  const payload = readDebugRecord(payloadValue);
  if (payload === null) {
    return null;
  }

  const usage = {
    usedTokens: readDebugNumber(payload.usedTokens),
    totalProcessedTokens: readDebugNumber(payload.totalProcessedTokens),
    totalOutputTokens: readDebugNumber(payload.totalOutputTokens),
    totalCachedInputTokens: readDebugNumber(payload.totalCachedInputTokens),
    maxTokens: readDebugNumber(payload.maxTokens),
    inputTokens: readDebugNumber(payload.inputTokens),
    cachedInputTokens: readDebugNumber(payload.cachedInputTokens),
    cacheWriteInputTokens: readDebugNumber(payload.cacheWriteInputTokens),
    totalCacheWriteInputTokens: readDebugNumber(payload.totalCacheWriteInputTokens),
    outputTokens: readDebugNumber(payload.outputTokens),
    reasoningOutputTokens: readDebugNumber(payload.reasoningOutputTokens),
    lastUsedTokens: readDebugNumber(payload.lastUsedTokens),
    lastInputTokens: readDebugNumber(payload.lastInputTokens),
    lastCachedInputTokens: readDebugNumber(payload.lastCachedInputTokens),
    lastCacheWriteInputTokens: readDebugNumber(payload.lastCacheWriteInputTokens),
    lastOutputTokens: readDebugNumber(payload.lastOutputTokens),
    lastReasoningOutputTokens: readDebugNumber(payload.lastReasoningOutputTokens),
    toolUses: readDebugNumber(payload.toolUses),
    durationMs: readDebugNumber(payload.durationMs),
    compactsAutomatically: readDebugBoolean(payload.compactsAutomatically),
    autoCompactTokenLimit: readDebugNumber(payload.autoCompactTokenLimit),
  };
  const tokenTypesPresent = [
    usage.inputTokens !== null || usage.lastInputTokens !== null ? "input" : null,
    usage.cachedInputTokens !== null || usage.lastCachedInputTokens !== null
      ? "cached-input"
      : null,
    usage.cacheWriteInputTokens !== null || usage.lastCacheWriteInputTokens !== null
      ? "cache-write-input"
      : null,
    usage.outputTokens !== null || usage.lastOutputTokens !== null ? "output" : null,
    usage.reasoningOutputTokens !== null || usage.lastReasoningOutputTokens !== null
      ? "reasoning-output"
      : null,
  ].filter((value): value is string => value !== null);

  return {
    ...usage,
    tokenTypesPresent,
    totals: {
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      totalCachedInputTokens: usage.totalCachedInputTokens,
      cacheWriteInputTokens: usage.cacheWriteInputTokens,
      totalCacheWriteInputTokens: usage.totalCacheWriteInputTokens,
      outputTokens: usage.outputTokens,
      reasoningOutputTokens: usage.reasoningOutputTokens,
    },
    latestDelta: {
      usedTokens: usage.lastUsedTokens,
      inputTokens: usage.lastInputTokens,
      cachedInputTokens: usage.lastCachedInputTokens,
      cacheWriteInputTokens: usage.lastCacheWriteInputTokens,
      outputTokens: usage.lastOutputTokens,
      reasoningOutputTokens: usage.lastReasoningOutputTokens,
    },
  };
}

function summarizeDebugContextWindowActivity(activity: OrchestrationThreadActivity | null) {
  if (activity === null) {
    return null;
  }
  return {
    ...summarizeDebugActivity(activity),
    usage: summarizeDebugContextWindowUsagePayload(activity.payload),
  };
}

function isDebugCodexThread(thread: Thread): boolean {
  return (
    String(thread.session?.provider ?? "") === "codex" ||
    String(thread.modelSelection.instanceId).startsWith("codex")
  );
}

function isContextCompactionActivity(activity: OrchestrationThreadActivity): boolean {
  const payload = readDebugRecord(activity.payload);
  return activity.kind === "context-compaction" || payload?.itemType === "context_compaction";
}

function contextCompactionActivityItemId(activity: OrchestrationThreadActivity): string {
  const payload = readDebugRecord(activity.payload);
  return readDebugString(payload?.itemId) ?? activity.id;
}

function threadHasActiveContextCompaction(thread: Thread, activeTurnId: TurnId | null): boolean {
  const activeCompactionsByItemId = new Map<string, OrchestrationThreadActivity>();

  for (const activity of thread.activities) {
    if (!isContextCompactionActivity(activity)) {
      continue;
    }
    if (activeTurnId !== null && activity.turnId !== activeTurnId) {
      continue;
    }

    const itemId = contextCompactionActivityItemId(activity);
    if (activity.kind === "tool.started") {
      activeCompactionsByItemId.set(itemId, activity);
      continue;
    }

    if (activity.kind === "tool.completed" || activity.kind === "context-compaction") {
      activeCompactionsByItemId.delete(itemId);
    }
  }

  return activeCompactionsByItemId.size > 0;
}

function summarizeDebugCodexCompaction(
  thread: Thread,
  latestContextWindowPayload: Record<string, unknown> | null,
) {
  if (!isDebugCodexThread(thread)) {
    return null;
  }

  const compactionActivities = thread.activities.filter(isContextCompactionActivity);
  const activeCompactionsByItemId = new Map<string, OrchestrationThreadActivity>();
  let startedCount = 0;
  let completedCount = 0;

  for (const activity of compactionActivities) {
    const itemId = contextCompactionActivityItemId(activity);
    if (activity.kind === "tool.started") {
      startedCount += 1;
      activeCompactionsByItemId.set(itemId, activity);
      continue;
    }
    if (activity.kind === "tool.completed" || activity.kind === "context-compaction") {
      completedCount += 1;
      activeCompactionsByItemId.delete(itemId);
    }
  }

  const latestUsedTokens =
    readDebugNumber(latestContextWindowPayload?.lastUsedTokens) ??
    readDebugNumber(latestContextWindowPayload?.usedTokens);
  const latestInputTokens =
    readDebugNumber(latestContextWindowPayload?.lastInputTokens) ??
    readDebugNumber(latestContextWindowPayload?.inputTokens);
  const latestPayloadLimit = readDebugNumber(latestContextWindowPayload?.autoCompactTokenLimit);
  // The adapter reports the provider instance's configured
  // `autoCompactTokenLimit` on every token-usage event. Prefer that observed
  // value over Cafe's bare default so this debug summary does not claim
  // 200,000 for an instance configured with a different limit.
  const effectiveAutoCompactTokenLimit =
    latestPayloadLimit ?? CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT;
  const latestCompactionActivity = compactionActivities.at(-1) ?? null;

  return {
    policy: {
      enabled: true,
      source: CODEX_AUTO_COMPACT_POLICY_SOURCE,
      autoCompactTokenLimit: effectiveAutoCompactTokenLimit,
      autoCompactTokenLimitScope: CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_SCOPE,
      appliesTo: ["thread/start", "thread/resume"],
      latestTokenUsagePayloadLimit: latestPayloadLimit,
    },
    latestContextWindow: {
      usedTokens: latestUsedTokens,
      inputTokens: latestInputTokens,
      maxTokens: readDebugNumber(latestContextWindowPayload?.maxTokens),
      abovePolicyLimit:
        latestUsedTokens !== null && latestUsedTokens >= effectiveAutoCompactTokenLimit,
    },
    activity: {
      contextCompactionActivityCount: compactionActivities.length,
      startedCount,
      completedCount,
      activeCount: activeCompactionsByItemId.size,
      latest:
        latestCompactionActivity === null ? null : summarizeDebugActivity(latestCompactionActivity),
      active: [...activeCompactionsByItemId.values()].slice(-3).map(summarizeDebugActivity),
    },
  };
}

function countBy<T>(items: readonly T[], keyOf: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = keyOf(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function roundDebugMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseDebugTimestamp(value: string | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function elapsedDebugMs(nowMs: number, value: string | null | undefined): number | null {
  const timestampMs = parseDebugTimestamp(value);
  return timestampMs === null ? null : Math.max(0, nowMs - timestampMs);
}

function durationDebugMs(
  start: string | null | undefined,
  end: string | null | undefined,
): number | null {
  const startMs = parseDebugTimestamp(start);
  const endMs = parseDebugTimestamp(end);
  return startMs === null || endMs === null ? null : Math.max(0, endMs - startMs);
}

function estimateDebugJsonChars(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function summarizeDebugMessage(message: ChatMessage) {
  return {
    id: message.id,
    role: message.role,
    turnId: message.turnId ?? null,
    createdAt: message.createdAt,
    completedAt: message.completedAt ?? null,
    streaming: message.streaming,
    textLength: message.text.length,
    textPreview: truncateDebugText(message.text),
    attachmentCount: message.attachments?.length ?? 0,
  };
}

function summarizeDebugActivity(activity: OrchestrationThreadActivity) {
  return {
    id: activity.id,
    kind: activity.kind,
    tone: activity.tone,
    summaryLength: activity.summary.length,
    summaryPreview: truncateDebugText(activity.summary),
    turnId: activity.turnId,
    sequence: activity.sequence ?? null,
    createdAt: activity.createdAt,
    payloadKeys: payloadKeys(activity.payload),
    payloadPreview: stringifyDebugPreview(activity.payload),
  };
}

function compareDebugIso(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function messageDebugEventAt(message: ChatMessage): string {
  return message.completedAt ?? message.createdAt;
}

function isAfterDebugBoundary(eventAt: string, boundaryAt: string | null): boolean {
  return boundaryAt !== null && eventAt > boundaryAt;
}

function classifyDebugMessageContinuationSignal(message: ChatMessage): string {
  switch (message.role) {
    case "assistant":
      return message.streaming ? "assistant-streaming-message" : "assistant-message";
    case "user":
      return "user-message";
    case "system":
      return "system-message";
  }
}

function classifyDebugActivityContinuationSignal(activity: OrchestrationThreadActivity): string {
  if (activity.kind === "context-window.updated") {
    return "token-usage";
  }
  if (
    activity.kind === "runtime.warning" ||
    activity.kind === "runtime.error" ||
    activity.kind === "turn.plan.updated" ||
    activity.kind === "approval.requested" ||
    activity.kind === "approval.resolved" ||
    activity.kind === "user-input.requested" ||
    activity.kind === "user-input.resolved"
  ) {
    return activity.kind.replaceAll(".", "-");
  }
  if (
    activity.kind.startsWith("tool.") ||
    activity.kind.startsWith("task.") ||
    activity.kind.startsWith("mcp.")
  ) {
    return activity.kind.replaceAll(".", "-");
  }
  return activity.kind;
}

function classifyDebugProviderSurfaceForActivity(activity: OrchestrationThreadActivity): string {
  if (activity.kind === "context-window.updated") {
    return "token-usage-meter";
  }
  if (activity.kind.startsWith("task.")) {
    return "background-task-monitor";
  }
  if (activity.kind.startsWith("tool.")) {
    return "tool-lifecycle";
  }
  if (activity.kind.startsWith("runtime.")) {
    return "runtime-transport";
  }
  if (activity.kind.startsWith("approval.") || activity.kind.startsWith("user-input.")) {
    return "human-input-gate";
  }
  if (activity.kind === "turn.plan.updated") {
    return "plan-projection";
  }
  return "provider-activity";
}

function activityIsProviderContinuationRelevant(activity: OrchestrationThreadActivity): boolean {
  return (
    activity.kind === "context-window.updated" ||
    activity.kind === "runtime.warning" ||
    activity.kind === "runtime.error" ||
    activity.kind === "turn.plan.updated" ||
    activity.kind === "approval.requested" ||
    activity.kind === "approval.resolved" ||
    activity.kind === "user-input.requested" ||
    activity.kind === "user-input.resolved" ||
    activity.kind.startsWith("tool.") ||
    activity.kind.startsWith("task.") ||
    activity.kind.startsWith("mcp.")
  );
}

function summarizeDebugContinuationMessage(
  message: ChatMessage,
  latestTurnCompletedAt: string | null,
  earliestCompletionSignalAt: string | null,
) {
  const eventAt = messageDebugEventAt(message);
  return {
    source: "message" as const,
    id: message.id,
    turnId: message.turnId ?? null,
    createdAt: message.createdAt,
    eventAt,
    completedAt: message.completedAt ?? null,
    signalKind: classifyDebugMessageContinuationSignal(message),
    providerSurface: "assistant-output",
    afterLatestTurnCompleted: isAfterDebugBoundary(eventAt, latestTurnCompletedAt),
    afterEarliestCompletionSignal: isAfterDebugBoundary(eventAt, earliestCompletionSignalAt),
    role: message.role,
    streaming: message.streaming,
    textLength: message.text.length,
    textPreview: truncateDebugText(message.text),
    attachmentCount: message.attachments?.length ?? 0,
  };
}

function summarizeDebugContinuationActivity(
  activity: OrchestrationThreadActivity,
  latestTurnCompletedAt: string | null,
  earliestCompletionSignalAt: string | null,
) {
  const tokenUsage =
    activity.kind === "context-window.updated"
      ? summarizeDebugContextWindowUsagePayload(activity.payload)
      : null;
  return {
    source: "activity" as const,
    id: activity.id,
    turnId: activity.turnId,
    sequence: activity.sequence ?? null,
    createdAt: activity.createdAt,
    eventAt: activity.createdAt,
    signalKind: classifyDebugActivityContinuationSignal(activity),
    providerSurface: classifyDebugProviderSurfaceForActivity(activity),
    afterLatestTurnCompleted: isAfterDebugBoundary(activity.createdAt, latestTurnCompletedAt),
    afterEarliestCompletionSignal: isAfterDebugBoundary(
      activity.createdAt,
      earliestCompletionSignalAt,
    ),
    kind: activity.kind,
    tone: activity.tone,
    summary: activity.summary,
    payloadKeys: payloadKeys(activity.payload),
    payloadPreview: stringifyDebugPreview(activity.payload, 500),
    tokenUsage,
  };
}

function summarizeDebugProviderContinuation(thread: Thread, nowMs: number) {
  const latestTurn = thread.latestTurn;
  const latestTurnId = latestTurn?.turnId ?? null;
  if (latestTurnId === null) {
    return null;
  }

  const latestTurnCompletedAt = latestTurn?.completedAt ?? null;
  const sameTurnMessages = thread.messages.filter((message) => message.turnId === latestTurnId);
  const sameTurnActivities = thread.activities.filter(
    (activity) => activity.turnId === latestTurnId,
  );
  const sameTurnDiffSummaries = thread.turnDiffSummaries.filter(
    (summary) => summary.turnId === latestTurnId,
  );
  const completionBoundaries = [
    latestTurnCompletedAt === null
      ? null
      : {
          source: "latestTurn.completedAt" as const,
          completedAt: latestTurnCompletedAt,
          state: latestTurn?.state ?? null,
          status: null,
          checkpointRef: null,
          assistantMessageId: latestTurn?.assistantMessageId ?? null,
          fileCount: null,
        },
    // `missing` provider-diff rows are mid-turn placeholders emitted before a
    // durable checkpoint exists; treating them as completion boundaries makes
    // ordinary later tool events look like post-completion lifecycle corruption.
    ...sameTurnDiffSummaries
      .filter(
        (summary) =>
          summary.status !== "missing" &&
          // The provider turn terminal event is the authoritative lifecycle
          // boundary. Checkpoint summaries can be captured, replayed, or
          // backfilled with older timestamps while Codex is still producing
          // tools and assistant items; those older summaries are useful
          // artifact metadata but not a provider-completion boundary.
          (latestTurnCompletedAt === null || summary.completedAt >= latestTurnCompletedAt),
      )
      .map((summary) => ({
        source: "turnDiff.completedAt" as const,
        completedAt: summary.completedAt,
        state: null,
        status: summary.status ?? null,
        checkpointRef: summary.checkpointRef ?? null,
        assistantMessageId: summary.assistantMessageId ?? null,
        fileCount: summary.files.length,
      })),
  ]
    .filter((boundary): boundary is NonNullable<typeof boundary> => boundary !== null)
    .toSorted((left, right) => compareDebugIso(left.completedAt, right.completedAt));
  const earliestCompletionSignalAt = completionBoundaries.at(0)?.completedAt ?? null;
  const latestCompletionSignalAt = completionBoundaries.at(-1)?.completedAt ?? null;
  const signals = [
    ...sameTurnMessages
      .filter((message) => message.role === "assistant")
      .map((message) =>
        summarizeDebugContinuationMessage(
          message,
          latestTurnCompletedAt,
          earliestCompletionSignalAt,
        ),
      ),
    ...sameTurnActivities
      .filter(activityIsProviderContinuationRelevant)
      .map((activity) =>
        summarizeDebugContinuationActivity(
          activity,
          latestTurnCompletedAt,
          earliestCompletionSignalAt,
        ),
      ),
  ].toSorted((left, right) => {
    const eventOrder = compareDebugIso(left.eventAt, right.eventAt);
    if (eventOrder !== 0) {
      return eventOrder;
    }
    return left.id.localeCompare(right.id);
  });
  const signalsAfterLatestTurnCompleted = signals.filter(
    (signal) => signal.afterLatestTurnCompleted,
  );
  const signalsAfterEarliestCompletionSignal = signals.filter(
    (signal) => signal.afterEarliestCompletionSignal,
  );
  const tokenUsageSignals = signals.filter((signal) => signal.signalKind === "token-usage");
  const tokenUsageSignalsAfterLatestTurnCompleted = signalsAfterLatestTurnCompleted.filter(
    (signal) => signal.signalKind === "token-usage",
  );
  const tokenUsageSignalsAfterEarliestCompletionSignal =
    signalsAfterEarliestCompletionSignal.filter((signal) => signal.signalKind === "token-usage");
  const latestSignal = signals.at(-1) ?? null;
  const latestSignalAfterEarliestCompletion = signalsAfterEarliestCompletionSignal.at(-1) ?? null;
  const latestSignalAfterLatestTurnCompleted = signalsAfterLatestTurnCompleted.at(-1) ?? null;

  return {
    provider: thread.session?.provider ?? null,
    providerInstanceId: thread.session?.providerInstanceId ?? null,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    latestTurnId,
    latestTurnState: latestTurn?.state ?? null,
    latestTurnCompletedAt,
    sameTurnMessageCount: sameTurnMessages.length,
    sameTurnActivityCount: sameTurnActivities.length,
    sameTurnDiffSummaryCount: sameTurnDiffSummaries.length,
    completionBoundaries: completionBoundaries.slice(-DEBUG_PROVIDER_COMPLETION_BOUNDARY_LIMIT),
    earliestCompletionSignalAt,
    latestCompletionSignalAt,
    signalCount: signals.length,
    signalCountsByKind: countBy(signals, (signal) => signal.signalKind),
    signalCountsByProviderSurface: countBy(signals, (signal) => signal.providerSurface),
    afterLatestTurnCompletedCount: signalsAfterLatestTurnCompleted.length,
    afterLatestTurnCompletedCountsByKind: countBy(
      signalsAfterLatestTurnCompleted,
      (signal) => signal.signalKind,
    ),
    afterEarliestCompletionSignalCount: signalsAfterEarliestCompletionSignal.length,
    afterEarliestCompletionSignalCountsByKind: countBy(
      signalsAfterEarliestCompletionSignal,
      (signal) => signal.signalKind,
    ),
    tokenUsageSignalCount: tokenUsageSignals.length,
    tokenUsageAfterLatestTurnCompletedCount: tokenUsageSignalsAfterLatestTurnCompleted.length,
    tokenUsageAfterEarliestCompletionSignalCount:
      tokenUsageSignalsAfterEarliestCompletionSignal.length,
    latestSignalAt: latestSignal?.eventAt ?? null,
    latestSignalAgeMs: elapsedDebugMs(nowMs, latestSignal?.eventAt),
    latestSignalKind: latestSignal?.signalKind ?? null,
    latestSignalProviderSurface: latestSignal?.providerSurface ?? null,
    latestSignalAfterEarliestCompletionAt: latestSignalAfterEarliestCompletion?.eventAt ?? null,
    latestSignalAfterEarliestCompletionKind:
      latestSignalAfterEarliestCompletion?.signalKind ?? null,
    latestSignalAfterLatestTurnCompletedAt: latestSignalAfterLatestTurnCompleted?.eventAt ?? null,
    latestSignalAfterLatestTurnCompletedKind:
      latestSignalAfterLatestTurnCompleted?.signalKind ?? null,
    latestTokenUsageSignal: tokenUsageSignals.at(-1) ?? null,
    latestTokenUsageAfterEarliestCompletionSignal:
      tokenUsageSignalsAfterEarliestCompletionSignal.at(-1) ?? null,
    latestTokenUsageAfterLatestTurnCompleted:
      tokenUsageSignalsAfterLatestTurnCompleted.at(-1) ?? null,
    recentSignals: signals.slice(-DEBUG_PROVIDER_CONTINUATION_SIGNAL_LIMIT),
    recentSignalsAfterEarliestCompletionSignal: signalsAfterEarliestCompletionSignal.slice(
      -DEBUG_PROVIDER_CONTINUATION_SIGNAL_LIMIT,
    ),
    recentSignalsAfterLatestTurnCompleted: signalsAfterLatestTurnCompleted.slice(
      -DEBUG_PROVIDER_CONTINUATION_SIGNAL_LIMIT,
    ),
  };
}

function parseDebugRetryProgress(message: string | null): {
  readonly retryAttempt: number | null;
  readonly retryLimit: number | null;
} {
  if (message === null) {
    return { retryAttempt: null, retryLimit: null };
  }
  const match = /(?:^|\b)Reconnecting\.\.\.\s+(\d+)\/(\d+)(?:\b|$)/.exec(message);
  if (!match) {
    return { retryAttempt: null, retryLimit: null };
  }
  const retryAttempt = Number.parseInt(match[1] ?? "", 10);
  const retryLimit = Number.parseInt(match[2] ?? "", 10);
  return {
    retryAttempt: Number.isFinite(retryAttempt) ? retryAttempt : null,
    retryLimit: Number.isFinite(retryLimit) ? retryLimit : null,
  };
}

function summarizeDebugProviderTransportActivity(activity: OrchestrationThreadActivity) {
  if (activity.kind !== "runtime.warning" && activity.kind !== "runtime.error") {
    return null;
  }

  const payload = readDebugRecord(activity.payload);
  const detail = readDebugRecord(payload?.detail);
  const error = readDebugRecord(detail?.error);
  const codexErrorInfo = readDebugRecord(error?.codexErrorInfo);
  const responseStreamDisconnected = readDebugRecord(codexErrorInfo?.responseStreamDisconnected);
  const message =
    readDebugString(payload?.message) ??
    readDebugString(error?.message) ??
    readDebugString(activity.summary);
  const additionalDetails = readDebugString(error?.additionalDetails);
  const retryProgress = parseDebugRetryProgress(message);
  const retrying = readDebugBoolean(payload?.retrying) ?? false;
  const willRetry = readDebugBoolean(detail?.willRetry);
  const isResponseStreamDisconnected =
    responseStreamDisconnected !== null ||
    additionalDetails?.includes("stream disconnected before completion") === true;
  const isWebsocketTransportIssue =
    additionalDetails?.toLowerCase().includes("websocket") === true ||
    message?.toLowerCase().includes("websocket") === true;
  const isRetryEvent =
    retrying ||
    willRetry === true ||
    retryProgress.retryAttempt !== null ||
    message?.startsWith("Reconnecting...") === true;

  if (!isRetryEvent && !isResponseStreamDisconnected && !isWebsocketTransportIssue) {
    return null;
  }

  return {
    id: activity.id,
    kind: activity.kind,
    createdAt: activity.createdAt,
    turnId: activity.turnId,
    message,
    retrying,
    willRetry,
    retryAttempt: retryProgress.retryAttempt,
    retryLimit: retryProgress.retryLimit,
    atRetryLimit:
      retryProgress.retryAttempt !== null &&
      retryProgress.retryLimit !== null &&
      retryProgress.retryAttempt >= retryProgress.retryLimit,
    responseStreamDisconnected: isResponseStreamDisconnected,
    httpStatusCode: readDebugNumber(responseStreamDisconnected?.httpStatusCode),
    additionalDetails:
      additionalDetails === null ? null : truncateDebugText(additionalDetails, 500),
  };
}

function summarizeDebugProviderTransport(
  activities: readonly OrchestrationThreadActivity[],
  nowMs: number,
) {
  const events = activities
    .map(summarizeDebugProviderTransportActivity)
    .filter((event): event is NonNullable<typeof event> => event !== null);
  const latest = events.at(-1) ?? null;
  const responseStreamDisconnectedCount = events.filter(
    (event) => event.responseStreamDisconnected,
  ).length;
  const retryEventCount = events.filter(
    (event) =>
      event.retrying ||
      event.willRetry === true ||
      event.retryAttempt !== null ||
      event.message?.startsWith("Reconnecting...") === true,
  ).length;
  const retryAttempts = events
    .map((event) => event.retryAttempt)
    .filter((value): value is number => value !== null);
  const retryLimits = events
    .map((event) => event.retryLimit)
    .filter((value): value is number => value !== null);

  return {
    eventCount: events.length,
    retryEventCount,
    responseStreamDisconnectedCount,
    maxRetryAttempt: retryAttempts.length > 0 ? Math.max(...retryAttempts) : null,
    retryLimit: retryLimits.length > 0 ? Math.max(...retryLimits) : null,
    atRetryLimit: events.some((event) => event.atRetryLimit),
    latest,
    latestEventAgeMs: elapsedDebugMs(nowMs, latest?.createdAt),
    events: events.slice(-DEBUG_RECENT_RUNTIME_EVENT_LIMIT),
  };
}

function summarizeDebugTurnDiff(diff: TurnDiffSummary) {
  return {
    turnId: diff.turnId,
    completedAt: diff.completedAt,
    status: diff.status ?? null,
    checkpointRef: diff.checkpointRef ?? null,
    assistantMessageId: diff.assistantMessageId ?? null,
    checkpointTurnCount: diff.checkpointTurnCount ?? null,
    fileCount: diff.files.length,
    files: diff.files.slice(0, 20),
  };
}

function summarizeDebugLatestTurn(latestTurn: Thread["latestTurn"]) {
  if (!latestTurn) {
    return null;
  }
  return {
    turnId: latestTurn.turnId,
    state: latestTurn.state,
    requestedAt: latestTurn.requestedAt,
    startedAt: latestTurn.startedAt,
    completedAt: latestTurn.completedAt,
    assistantMessageId: latestTurn.assistantMessageId,
    sourceProposedPlan: latestTurn.sourceProposedPlan ?? null,
  };
}

function summarizeDebugSession(session: Thread["session"]) {
  if (!session) {
    return null;
  }
  return {
    provider: session.provider,
    providerInstanceId: session.providerInstanceId ?? null,
    status: session.status,
    orchestrationStatus: session.orchestrationStatus,
    activeTurnId: session.activeTurnId ?? null,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastError: session.lastError ?? null,
  };
}

function summarizeDebugGoal(goal: Thread["goal"]) {
  if (!goal) {
    return null;
  }
  // Goal objectives are user-authored prompt content. The debug endpoint only
  // needs lifecycle/accounting fields to diagnose continuation behavior.
  return {
    status: goal.status,
    tokenBudgetConfigured: goal.tokenBudget !== null,
    tokenBudget: goal.tokenBudget,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

function activityIsLifecycleRelevant(activity: OrchestrationThreadActivity): boolean {
  return (
    activity.kind === "runtime.warning" ||
    activity.kind === "runtime.error" ||
    activity.kind === "tool.started" ||
    activity.kind === "tool.updated" ||
    activity.kind === "tool.completed" ||
    activity.kind === "task.started" ||
    activity.kind === "task.progress" ||
    activity.kind === "task.completed" ||
    activity.kind === "turn.plan.updated" ||
    activity.kind === "approval.requested" ||
    activity.kind === "approval.resolved" ||
    activity.kind === "user-input.requested" ||
    activity.kind === "user-input.resolved"
  );
}

function summarizeDebugThreadLifecycle(thread: Thread, nowMs: number) {
  const session = thread.session;
  const latestTurn = thread.latestTurn;
  const activeTurnId = session?.activeTurnId ?? null;
  const latestTurnId = latestTurn?.turnId ?? null;
  const phase = derivePhase(session);
  const latestTurnSettled = isLatestTurnSettled(latestTurn, session);
  const activeTurnMessages =
    latestTurnId === null
      ? []
      : thread.messages.filter((message) => message.turnId === latestTurnId);
  const activeTurnActivities =
    latestTurnId === null
      ? []
      : thread.activities.filter((activity) => activity.turnId === latestTurnId);
  const streamingMessages = thread.messages.filter((message) => message.streaming);
  const latestTurnCompletedAt = latestTurn?.completedAt ?? null;
  const activitiesAfterLatestTurnCompleted =
    latestTurnId !== null && latestTurnCompletedAt !== null
      ? activeTurnActivities.filter((activity) => activity.createdAt > latestTurnCompletedAt)
      : [];
  const messagesAfterLatestTurnCompleted =
    latestTurnId !== null && latestTurnCompletedAt !== null
      ? activeTurnMessages.filter((message) => messageDebugEventAt(message) > latestTurnCompletedAt)
      : [];
  const providerContinuation = summarizeDebugProviderContinuation(thread, nowMs);
  const sessionActiveTurnMatchesLatestTurn =
    activeTurnId !== null && latestTurnId !== null && activeTurnId === latestTurnId;
  const staleCompletedActiveTurn =
    session?.status === "running" &&
    activeTurnId !== null &&
    sessionActiveTurnMatchesLatestTurn &&
    latestTurn?.state === "completed" &&
    latestTurn.completedAt !== null;
  const latestTurnCompletedButSessionRunning =
    latestTurn?.completedAt != null && session?.status === "running";
  const latestTurnReadyButSessionOwnsActiveTurn =
    latestTurn?.completedAt != null &&
    activeTurnId !== null &&
    sessionActiveTurnMatchesLatestTurn &&
    session?.orchestrationStatus !== "error" &&
    session?.orchestrationStatus !== "interrupted" &&
    session?.orchestrationStatus !== "stopped";
  const latestTurnRunningButSessionNotRunning =
    latestTurn?.state === "running" && session?.status !== "running";
  const hasStreamingMessagesButNotRunning = streamingMessages.length > 0 && phase !== "running";
  const redFlags = [
    staleCompletedActiveTurn ? "stale-completed-active-turn" : null,
    latestTurnCompletedButSessionRunning ? "latest-turn-completed-but-session-running" : null,
    latestTurnReadyButSessionOwnsActiveTurn ? "completed-turn-still-owned-by-session" : null,
    latestTurnRunningButSessionNotRunning ? "latest-turn-running-session-not-running" : null,
    hasStreamingMessagesButNotRunning ? "streaming-message-while-not-running" : null,
    messagesAfterLatestTurnCompleted.length > 0 ? "message-after-latest-turn-completed" : null,
    activitiesAfterLatestTurnCompleted.length > 0 ? "activity-after-latest-turn-completed" : null,
    (providerContinuation?.afterLatestTurnCompletedCount ?? 0) > 0
      ? "provider-signal-after-latest-turn-completed"
      : null,
    (providerContinuation?.afterEarliestCompletionSignalCount ?? 0) > 0
      ? "provider-signal-after-earliest-completion-signal"
      : null,
    (providerContinuation?.tokenUsageAfterEarliestCompletionSignalCount ?? 0) > 0
      ? "token-usage-after-completion-signal"
      : null,
  ].filter((value): value is string => value !== null);

  return {
    environmentId: thread.environmentId,
    id: thread.id,
    title: thread.title,
    projectId: thread.projectId,
    phase,
    session: summarizeDebugSession(session),
    goal: summarizeDebugGoal(thread.goal),
    latestTurn: summarizeDebugLatestTurn(latestTurn),
    latestTurnSettled,
    activeTurnId,
    latestTurnId,
    sessionActiveTurnMatchesLatestTurn,
    isSessionRunning: session?.status === "running",
    isLatestTurnRunning: latestTurn?.state === "running",
    hasUnsettledLatestTurn: latestTurn !== null && !latestTurnSettled,
    staleCompletedActiveTurn,
    latestTurnCompletedButSessionRunning,
    latestTurnReadyButSessionOwnsActiveTurn,
    latestTurnRunningButSessionNotRunning,
    streamingMessageCount: streamingMessages.length,
    streamingMessageIds: streamingMessages.map((message) => message.id),
    hasStreamingMessagesButNotRunning,
    activeTurnMessageCount: activeTurnMessages.length,
    activeTurnActivityCount: activeTurnActivities.length,
    messageAfterLatestTurnCompletedCount: messagesAfterLatestTurnCompleted.length,
    activityAfterLatestTurnCompletedCount: activitiesAfterLatestTurnCompleted.length,
    redFlags,
    providerContinuation,
    latestActiveTurnMessage:
      activeTurnMessages.length > 0 ? summarizeDebugMessage(activeTurnMessages.at(-1)!) : null,
    latestActiveTurnActivity:
      activeTurnActivities.length > 0 ? summarizeDebugActivity(activeTurnActivities.at(-1)!) : null,
    latestMessageAfterLatestTurnCompleted:
      messagesAfterLatestTurnCompleted.length > 0
        ? summarizeDebugMessage(messagesAfterLatestTurnCompleted.at(-1)!)
        : null,
    latestActivityAfterLatestTurnCompleted:
      activitiesAfterLatestTurnCompleted.length > 0
        ? summarizeDebugActivity(activitiesAfterLatestTurnCompleted.at(-1)!)
        : null,
    recentLifecycleActivities: activeTurnActivities
      .filter(activityIsLifecycleRelevant)
      .slice(-12)
      .map(summarizeDebugActivity),
  };
}

function summarizeDebugThreadPerformance(thread: Thread, nowMs: number) {
  const latestTurn = thread.latestTurn;
  const latestTurnId = latestTurn?.turnId ?? null;
  const latestTurnMessages =
    latestTurnId === null
      ? []
      : thread.messages.filter((message) => message.turnId === latestTurnId);
  const latestTurnActivities =
    latestTurnId === null
      ? []
      : thread.activities.filter((activity) => activity.turnId === latestTurnId);
  const firstAssistantMessage =
    latestTurnMessages.find((message) => message.role === "assistant") ?? null;
  const lastAssistantMessage =
    latestTurnMessages.findLast((message) => message.role === "assistant") ?? null;
  const latestMessage = thread.messages.at(-1) ?? null;
  const latestActivity = thread.activities.at(-1) ?? null;
  const latestTurnRuntimeActivities = latestTurnActivities.filter(
    (activity) => activity.kind === "runtime.warning" || activity.kind === "runtime.error",
  );
  const latestRuntimeActivity = latestTurnRuntimeActivities.at(-1) ?? null;
  const providerTransport = summarizeDebugProviderTransport(latestTurnRuntimeActivities, nowMs);
  const contextWindowActivities = thread.activities.filter(
    (activity) => activity.kind === "context-window.updated",
  );
  const latestContextWindowActivity = contextWindowActivities.at(-1) ?? null;
  const latestContextWindowPayload = readDebugRecord(latestContextWindowActivity?.payload);
  const codexCompaction = summarizeDebugCodexCompaction(thread, latestContextWindowPayload);
  const latestContextInputTokens =
    readDebugNumber(latestContextWindowPayload?.lastInputTokens) ??
    readDebugNumber(latestContextWindowPayload?.inputTokens);
  const messageTextChars = thread.messages.reduce(
    (total, message) => total + message.text.length,
    0,
  );
  const activitySummaryChars = thread.activities.reduce(
    (total, activity) => total + activity.summary.length,
    0,
  );
  const activityPayloadJsonChars = thread.activities.reduce(
    (total, activity) => total + estimateDebugJsonChars(activity.payload),
    0,
  );
  const streamingMessageCount = thread.messages.filter((message) => message.streaming).length;
  const activeTurnElapsedMs =
    latestTurn?.state === "running" ? elapsedDebugMs(nowMs, latestTurn.requestedAt) : null;
  const firstAssistantLatencyMs = durationDebugMs(
    latestTurn?.requestedAt,
    firstAssistantMessage?.createdAt,
  );
  const startedToFirstAssistantMs = durationDebugMs(
    latestTurn?.startedAt,
    firstAssistantMessage?.createdAt,
  );
  const assistantCompletionLatencyMs = durationDebugMs(
    latestTurn?.requestedAt,
    lastAssistantMessage?.completedAt ?? latestTurn?.completedAt,
  );
  const pressureFlags = [
    thread.messages.length >= DEBUG_THREAD_DETAIL_MESSAGE_LIMIT
      ? "message-window-at-server-limit"
      : null,
    thread.activities.length >= DEBUG_THREAD_DETAIL_ACTIVITY_LIMIT
      ? "activity-window-at-server-limit"
      : null,
    messageTextChars >= DEBUG_LARGE_THREAD_TEXT_CHARS ? "large-message-text-window" : null,
    activityPayloadJsonChars >= DEBUG_LARGE_ACTIVITY_PAYLOAD_CHARS
      ? "large-activity-payload-window"
      : null,
    streamingMessageCount > 0 && latestTurn?.state !== "running"
      ? "streaming-message-without-running-latest-turn"
      : null,
    latestTurnRuntimeActivities.length > 0 ? "latest-turn-runtime-warnings" : null,
    providerTransport.retryEventCount > 0 ? "provider-transport-retries" : null,
    providerTransport.responseStreamDisconnectedCount > 0
      ? "provider-response-stream-disconnects"
      : null,
    providerTransport.atRetryLimit ? "provider-transport-at-retry-limit" : null,
    latestTurn?.state === "running" &&
    providerTransport.latestEventAgeMs !== null &&
    providerTransport.latestEventAgeMs >= 60_000
      ? "running-turn-stalled-after-provider-transport-warning"
      : null,
    latestContextInputTokens !== null && latestContextInputTokens >= 100_000
      ? "large-context-input-token-count"
      : null,
  ].filter((flag): flag is string => flag !== null);

  return {
    modelSelection: thread.modelSelection,
    limits: {
      threadDetailMessageLimit: DEBUG_THREAD_DETAIL_MESSAGE_LIMIT,
      threadDetailActivityLimit: DEBUG_THREAD_DETAIL_ACTIVITY_LIMIT,
      recentMessageLimit: DEBUG_RECENT_MESSAGE_LIMIT,
      recentActivityLimit: DEBUG_RECENT_ACTIVITY_LIMIT,
      providerContinuationSignalLimit: DEBUG_PROVIDER_CONTINUATION_SIGNAL_LIMIT,
      providerCompletionBoundaryLimit: DEBUG_PROVIDER_COMPLETION_BOUNDARY_LIMIT,
    },
    counts: {
      messages: thread.messages.length,
      activities: thread.activities.length,
      latestTurnMessages: latestTurnMessages.length,
      latestTurnActivities: latestTurnActivities.length,
      latestTurnRuntimeActivities: latestTurnRuntimeActivities.length,
      contextWindowUpdates: contextWindowActivities.length,
      streamingMessages: streamingMessageCount,
    },
    approximateChars: {
      messageText: messageTextChars,
      activitySummaries: activitySummaryChars,
      activityPayloadJson: activityPayloadJsonChars,
    },
    latency: {
      latestTurnState: latestTurn?.state ?? null,
      latestTurnRequestedAt: latestTurn?.requestedAt ?? null,
      latestTurnStartedAt: latestTurn?.startedAt ?? null,
      latestTurnCompletedAt: latestTurn?.completedAt ?? null,
      requestedToStartedMs: durationDebugMs(latestTurn?.requestedAt, latestTurn?.startedAt),
      requestedToFirstAssistantMs: firstAssistantLatencyMs,
      startedToFirstAssistantMs,
      requestedToAssistantCompletedMs: assistantCompletionLatencyMs,
      activeTurnElapsedMs,
      lastMessageAgeMs: elapsedDebugMs(nowMs, latestMessage?.createdAt),
      lastActivityAgeMs: elapsedDebugMs(nowMs, latestActivity?.createdAt),
    },
    latestMessage: latestMessage === null ? null : summarizeDebugMessage(latestMessage),
    latestActivity: latestActivity === null ? null : summarizeDebugActivity(latestActivity),
    latestRuntimeActivity:
      latestRuntimeActivity === null ? null : summarizeDebugActivity(latestRuntimeActivity),
    providerTransport,
    latestContextWindowActivity: summarizeDebugContextWindowActivity(latestContextWindowActivity),
    compaction: codexCompaction,
    pressureFlags,
  };
}

function summarizeDebugNotableThread(input: {
  readonly thread: Thread;
  readonly lifecycle: ReturnType<typeof summarizeDebugThreadLifecycle> | null;
  readonly nowMs: number;
}) {
  return {
    id: input.thread.id,
    title: input.thread.title,
    projectId: input.thread.projectId,
    worktreePath: input.thread.worktreePath,
    error: input.thread.error ?? null,
    session: summarizeDebugSession(input.thread.session),
    latestTurn: summarizeDebugLatestTurn(input.thread.latestTurn),
    lifecycle: input.lifecycle,
    performance: summarizeDebugThreadPerformance(input.thread, input.nowMs),
  };
}

const EMPTY_PROVIDERS: ServerProvider[] = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};
const EMPTY_FOLLOW_UP_QUEUE: FollowUpQueueItem[] = [];
// Projection and connection changes start normal queue delivery immediately.
// This interval is only a safety check for a lost notification.
// A short interval can repeat a rejected request while the renderer has stale state.
const FOLLOW_UP_QUEUE_WATCHDOG_INTERVAL_MS = 15_000;
type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connectionState: "connecting" | "disconnected" | "error";
};

function readComposerHandle(
  composerRef: RefObject<ChatComposerHandle | null>,
): ChatComposerHandle | null {
  return composerRef.current;
}

type ThreadPlanCatalogEntry = Pick<Thread, "id" | "proposedPlans">;

function useThreadPlanCatalog(threadIds: readonly ThreadId[]): ThreadPlanCatalogEntry[] {
  return useStore(
    useMemo(() => {
      let previousThreadIds: readonly ThreadId[] = [];
      let previousResult: ThreadPlanCatalogEntry[] = [];
      let previousEntries = new Map<
        ThreadId,
        {
          shell: object | null;
          proposedPlanIds: readonly string[] | undefined;
          proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;
          entry: ThreadPlanCatalogEntry;
        }
      >();

      return (state) => {
        const sameThreadIds =
          previousThreadIds.length === threadIds.length &&
          previousThreadIds.every((id, index) => id === threadIds[index]);
        const nextEntries = new Map<
          ThreadId,
          {
            shell: object | null;
            proposedPlanIds: readonly string[] | undefined;
            proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;
            entry: ThreadPlanCatalogEntry;
          }
        >();
        const nextResult: ThreadPlanCatalogEntry[] = [];
        let changed = !sameThreadIds;

        for (const threadId of threadIds) {
          let shell: object | undefined;
          let proposedPlanIds: readonly string[] | undefined;
          let proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;

          for (const environmentState of Object.values(state.environmentStateById)) {
            const matchedShell = environmentState.threadShellById[threadId];
            if (!matchedShell) {
              continue;
            }
            shell = matchedShell;
            proposedPlanIds = environmentState.proposedPlanIdsByThreadId[threadId];
            proposedPlansById = environmentState.proposedPlanByThreadId[threadId] as
              | Record<string, Thread["proposedPlans"][number]>
              | undefined;
            break;
          }

          if (!shell) {
            const previous = previousEntries.get(threadId);
            if (
              previous &&
              previous.shell === null &&
              previous.proposedPlanIds === undefined &&
              previous.proposedPlansById === undefined
            ) {
              nextEntries.set(threadId, previous);
              continue;
            }
            changed = true;
            nextEntries.set(threadId, {
              shell: null,
              proposedPlanIds: undefined,
              proposedPlansById: undefined,
              entry: { id: threadId, proposedPlans: EMPTY_PROPOSED_PLANS },
            });
            continue;
          }

          const previous = previousEntries.get(threadId);
          if (
            previous &&
            previous.shell === shell &&
            previous.proposedPlanIds === proposedPlanIds &&
            previous.proposedPlansById === proposedPlansById
          ) {
            nextEntries.set(threadId, previous);
            nextResult.push(previous.entry);
            continue;
          }

          changed = true;
          const proposedPlans =
            proposedPlanIds && proposedPlanIds.length > 0 && proposedPlansById
              ? proposedPlanIds.flatMap((planId) => {
                  const proposedPlan = proposedPlansById?.[planId];
                  return proposedPlan ? [proposedPlan] : [];
                })
              : EMPTY_PROPOSED_PLANS;
          const entry = { id: threadId, proposedPlans };
          nextEntries.set(threadId, {
            shell,
            proposedPlanIds,
            proposedPlansById,
            entry,
          });
          nextResult.push(entry);
        }

        if (!changed && previousResult.length === nextResult.length) {
          return previousResult;
        }

        previousThreadIds = threadIds;
        previousEntries = nextEntries;
        previousResult = nextResult;
        return nextResult;
      };
    }, [threadIds]),
  );
}

function formatOutgoingPrompt(params: {
  provider: ProviderDriverKind;
  model: string | null;
  models: ReadonlyArray<ServerProvider["models"][number]>;
  effort: string | null;
  text: string;
}): string {
  const caps = getProviderModelCapabilities(params.models, params.model, params.provider);
  const promptEffort = resolvePromptInjectedEffort(caps, params.effort);
  return applyClaudePromptEffortPrefix(params.text, promptEffort);
}
type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      routeKind: "draft";
      draftId: DraftId;
    };

interface ComposerSendSnapshot {
  promptText: string;
  draftPromptText: string;
  ephemeralBrowserContext: string;
  deepResearch: boolean;
  images: ComposerImageAttachment[];
  provider: ProviderDriverKind;
  model: string | null;
  providerModels: ReadonlyArray<ServerProvider["models"][number]>;
  promptEffort: string | null;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
}

const buildAttachmentsForSnapshot = async (
  snapshot: ComposerSendSnapshot,
): Promise<OrchestrationUploadChatAttachment[]> =>
  Promise.all(
    snapshot.images.map(async (image) => ({
      type: "image" as const,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: await readFileAsDataUrl(image.file),
    })),
  );

interface FollowUpQueueItem extends ComposerSendSnapshot {
  id: ManualFollowUpId;
  messageId: MessageId;
  reservationCommandId: CommandId;
  enqueueCommandId: CommandId;
  enqueueStatus: "pending" | "reserving" | "reserved" | "submitting" | "acknowledged" | "rejected";
  enqueueRetryAfterMs: number;
  titleSeed: string;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  /**
   * Exact one-shot target for a local first-turn draft promotion. A queued
   * operator command must never follow navigation to an unrelated server
   * thread merely because the draft projection disappeared.
   */
  serverHandoffTarget: ScopedThreadRef | null;
  queuedAt: string;
  expanded: boolean;
  blockedReason: string | null;
  automaticSteerRetry?: {
    readonly nonSteerableTurnKind: CodexNonSteerableTurnKind;
    readonly sourceMessageId: MessageId;
  } | null;
}

interface QueuedFollowUpPendingDispatch {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: MessageId;
  dispatchedAt: string;
}

type CodexNonSteerableTurnKind = "review" | "compact";

interface PendingSteerDispatch {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly turnId: TurnId | null;
  readonly snapshot: ComposerSendSnapshot;
  readonly dispatchedAt: string;
}

interface PendingSteerInterruptRecovery {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly interruptedTurnId: TurnId | null;
  readonly pendingMessageIds: readonly MessageId[];
  readonly requestedAt: string;
}

function followUpThreadMapKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return followUpQueueStateKey({ environmentId, threadId });
}

function manualFollowUpMapKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  followUpId: ManualFollowUpId,
): string {
  return JSON.stringify([environmentId, threadId, followUpId]);
}

interface ManualStopBarrier {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly interruptedTurnId: TurnId | null;
  readonly requestedAt: string;
}

function pendingSteerDispatchesForThread(
  current: Record<string, PendingSteerDispatch>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): PendingSteerDispatch[] {
  return Object.values(current)
    .filter((pending) => pending.environmentId === environmentId && pending.threadId === threadId)
    .toSorted((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
}

function threadHasProviderInterruptCompletedForRecovery(
  thread: Thread,
  recovery: PendingSteerInterruptRecovery,
): boolean {
  return thread.activities.some((activity) => {
    if (activity.kind !== "provider.turn.interrupt.completed") {
      return false;
    }
    if (activity.createdAt < recovery.requestedAt) {
      return false;
    }
    return recovery.interruptedTurnId === null || activity.turnId === recovery.interruptedTurnId;
  });
}

function threadHasProviderInterruptFailedForRecovery(
  thread: Thread,
  recovery: PendingSteerInterruptRecovery,
): boolean {
  return thread.activities.some((activity) => {
    if (activity.kind !== "provider.turn.interrupt.failed") {
      return false;
    }
    if (activity.createdAt < recovery.requestedAt) {
      return false;
    }
    return recovery.interruptedTurnId === null || activity.turnId === recovery.interruptedTurnId;
  });
}

function readRetryableSteerFailure(activity: OrchestrationThreadActivity): {
  readonly messageId: MessageId;
  readonly turnKind: CodexNonSteerableTurnKind | null;
} | null {
  if (activity.kind !== "provider.turn.steer.failed") {
    return null;
  }
  const payload = readRetryableSteerFailurePayload(activity.payload);
  if (payload === null) {
    return null;
  }
  return {
    messageId: MessageId.make(payload.messageId),
    turnKind: payload.nonSteerableTurnKind,
  };
}

function isAutomaticSteerRetryItem(item: FollowUpQueueItem): boolean {
  return item.automaticSteerRetry != null;
}

function resolveAutomaticSteerRetryBlocker(input: {
  readonly item: FollowUpQueueItem;
  readonly thread: Thread;
  readonly phase: SessionPhase;
}): "context-compaction-active" | "review-active-turn" | null {
  const retry = input.item.automaticSteerRetry ?? null;
  if (retry === null) {
    return null;
  }

  // Upstream Codex reports `activeTurnNotSteerable` for `/review` and
  // `/compact`. A compact-blocked steer should be retried only after the
  // compaction item finishes; a review-blocked steer must wait until the
  // current active turn is no longer running and can become the next turn.
  if (retry.nonSteerableTurnKind === "compact") {
    if (
      input.phase === "running" &&
      threadHasActiveContextCompaction(input.thread, input.thread.session?.activeTurnId ?? null)
    ) {
      return "context-compaction-active";
    }
    return null;
  }

  return input.phase === "running" ? "review-active-turn" : null;
}

function readSteerFailureMessageId(activity: OrchestrationThreadActivity): MessageId | null {
  if (activity.kind !== "provider.turn.steer.failed") {
    return null;
  }
  const payload = readDebugRecord(activity.payload);
  const messageId = readDebugString(payload?.messageId);
  return messageId === null ? null : MessageId.make(messageId);
}

function readSteerRecoveryMessageId(activity: OrchestrationThreadActivity): MessageId | null {
  if (activity.kind !== "runtime.warning") {
    return null;
  }
  const payload = readDebugRecord(activity.payload);
  if (readDebugString(payload?.recovery) !== "turn-start-after-no-active-turn") {
    return null;
  }
  const messageId = readDebugString(payload?.messageId);
  return messageId === null ? null : MessageId.make(messageId);
}

function threadHasAssistantResponseAfterSteer(thread: Thread, pending: PendingSteerDispatch) {
  return thread.messages.some(
    (message) =>
      message.role === "assistant" &&
      message.createdAt > pending.dispatchedAt &&
      (pending.turnId === null || message.turnId === pending.turnId),
  );
}

function threadHasTerminalTurnAfterSteer(thread: Thread, pending: PendingSteerDispatch) {
  const latestTurn = thread.latestTurn;
  return (
    latestTurn !== null &&
    latestTurn.completedAt !== null &&
    latestTurn.completedAt > pending.dispatchedAt &&
    (pending.turnId === null || latestTurn.turnId === pending.turnId)
  );
}

function threadHasSteerFailureForMessage(thread: Thread, messageId: MessageId) {
  return thread.activities.some((activity) => readSteerFailureMessageId(activity) === messageId);
}

function threadHasSteerRecoveryForMessage(thread: Thread, messageId: MessageId) {
  return thread.activities.some((activity) => readSteerRecoveryMessageId(activity) === messageId);
}

function threadHasSteerProcessingStarted(thread: Thread, pending: PendingSteerDispatch) {
  return thread.activities.some((activity) => {
    if (activity.kind !== "task.progress") {
      return false;
    }
    if (activity.createdAt < pending.dispatchedAt) {
      return false;
    }

    const payload = readDebugRecord(activity.payload);
    const taskId = readDebugString(payload?.taskId);
    const description = readDebugString(payload?.description);
    const detail = readDebugString(payload?.detail);
    const isSteerProcessingActivity =
      taskId?.startsWith("codex-turn-steer-processing:") === true ||
      description === "Codex app-server began processing turn/steer." ||
      detail === "Codex app-server began processing turn/steer.";
    if (!isSteerProcessingActivity) {
      return false;
    }
    if (pending.turnId === null || activity.turnId === pending.turnId) {
      return true;
    }

    // Codex can ACK a turn/start or steer against Cafe's provisional active
    // turn id, then report the concrete app-server active turn under a
    // different id. The backend repairs that projection, but the renderer may
    // still be holding an older pending-steer marker from before the repair.
    // Treat the explicit Codex steer-processing marker as enough to clear that
    // marker when it lands on the current provider-owned turn for the same
    // thread; unrelated task.progress rows still cannot clear it.
    return (
      thread.session?.provider === "codex" &&
      activity.turnId !== null &&
      (activity.turnId === thread.session.activeTurnId ||
        activity.turnId === thread.latestTurn?.turnId)
    );
  });
}

function threadHasResolvedPendingSteer(thread: Thread, pending: PendingSteerDispatch) {
  return shouldResolvePendingSteerDispatch({
    provider: thread.session?.provider,
    terminalTurnAfterSteer: threadHasTerminalTurnAfterSteer(thread, pending),
    steerProcessingStarted: threadHasSteerProcessingStarted(thread, pending),
    steerFailureRecorded: threadHasSteerFailureForMessage(thread, pending.messageId),
    steerRecoveryRecorded: threadHasSteerRecoveryForMessage(thread, pending.messageId),
    assistantResponseAfterSteer: threadHasAssistantResponseAfterSteer(thread, pending),
  });
}

function revokeQueuedFollowUpPreviewUrls(item: FollowUpQueueItem): void {
  for (const image of item.images) {
    revokeBlobPreviewUrl(image.previewUrl);
  }
}

function optimisticAttachmentsForSnapshot(snapshot: ComposerSendSnapshot) {
  return snapshot.images.map((image) => ({
    type: "image" as const,
    id: image.id,
    name: image.name,
    mimeType: image.mimeType,
    sizeBytes: image.sizeBytes,
    previewUrl: image.previewUrl,
  }));
}

function useLocalDispatchState(input: {
  activeThread: Thread | undefined;
  activeLatestTurn: Thread["latestTurn"] | null;
  phase: SessionPhase;
  activePendingApproval: ApprovalRequestId | null;
  activePendingUserInput: ApprovalRequestId | null;
  threadError: string | null | undefined;
}) {
  const [localDispatch, setLocalDispatch] = useState<LocalDispatchSnapshot | null>(null);

  const beginLocalDispatch = useCallback(
    (options?: { preparingWorktree?: boolean }) => {
      const preparingWorktree = Boolean(options?.preparingWorktree);
      setLocalDispatch((current) => {
        if (current) {
          return current.preparingWorktree === preparingWorktree
            ? current
            : { ...current, preparingWorktree };
        }
        return createLocalDispatchSnapshot(input.activeThread, options);
      });
    },
    [input.activeThread],
  );

  const resetLocalDispatch = useCallback(() => {
    setLocalDispatch(null);
  }, []);

  const serverAcknowledgedLocalDispatch = useMemo(
    () =>
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: input.phase,
        latestTurn: input.activeLatestTurn,
        session: input.activeThread?.session ?? null,
        hasPendingApproval: input.activePendingApproval !== null,
        hasPendingUserInput: input.activePendingUserInput !== null,
        threadError: input.threadError,
      }),
    [
      input.activeLatestTurn,
      input.activePendingApproval,
      input.activePendingUserInput,
      input.activeThread?.session,
      input.phase,
      input.threadError,
      localDispatch,
    ],
  );

  useEffect(() => {
    if (!serverAcknowledgedLocalDispatch) {
      return;
    }
    resetLocalDispatch();
  }, [resetLocalDispatch, serverAcknowledgedLocalDispatch]);

  return {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt: localDispatch?.startedAt ?? null,
    isPreparingWorktree: localDispatch?.preparingWorktree ?? false,
    isSendBusy: localDispatch !== null && !serverAcknowledgedLocalDispatch,
    serverAcknowledgedLocalDispatch,
  };
}

export default function ChatView(props: ChatViewProps) {
  const { registerChatAnchor } = useAmbientVideoWorkspace();
  const {
    environmentId,
    threadId,
    routeKind,
    onDiffPanelOpen,
    reserveTitleBarControlInset = true,
  } = props;
  const draftId = routeKind === "draft" ? props.draftId : null;
  const routeThreadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const routeThreadKey = useMemo(() => scopedThreadKey(routeThreadRef), [routeThreadRef]);
  const composerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const serverThread = useStore(
    useMemo(
      () => createThreadSelectorByRef(routeKind === "server" ? routeThreadRef : null),
      [routeKind, routeThreadRef],
    ),
  );
  const activeAutoNudgeConfig = useStore((store) =>
    routeKind === "server"
      ? (selectEnvironmentState(store, routeThreadRef.environmentId).threadAutoNudgeConfigById[
          routeThreadRef.threadId
        ] ?? null)
      : null,
  );
  const setStoreThreadError = useStore((store) => store.setError);
  const markThreadVisited = useUiStateStore((store) => store.markThreadVisited);
  const activeThreadLastVisitedAt = useUiStateStore((store) =>
    routeKind === "server" ? store.threadLastVisitedAtById[routeThreadKey] : undefined,
  );
  const persistedPlanSidebarOpen = useUiStateStore((store) =>
    routeKind === "server" ? store.threadPlanSidebarOpenById[routeThreadKey] : undefined,
  );
  const setPersistedPlanSidebarOpen = useUiStateStore((store) => store.setThreadPlanSidebarOpen);
  const persistedRightPanelTab = useUiStateStore(
    (store) => store.threadRightPanelTabById[routeThreadKey],
  );
  const workflowNodeExpandedById = useUiStateStore(
    (store) => store.threadWorkflowNodeExpandedById[routeThreadKey] ?? EMPTY_BOOLEAN_RECORD,
  );
  const setPersistedRightPanelTab = useUiStateStore((store) => store.setThreadRightPanelTab);
  const setPersistedWorkflowNodeExpanded = useUiStateStore(
    (store) => store.setThreadWorkflowNodeExpanded,
  );
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const autoNudgeSuppressed = useAutoNudgeSuppressedState();
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const timestampFormat = settings.timestampFormat;
  const autoOpenPlanSidebar = settings.autoOpenPlanSidebar;
  const navigate = useNavigate();
  const rawSearch = useSearch({
    strict: false,
    select: (params) => parseDiffRouteSearch(params),
  });
  const { resolvedTheme } = useTheme();
  // Granular store selectors — avoid subscribing to prompt changes.
  const composerRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.runtimeMode ?? null,
  );
  const composerInteractionMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.interactionMode ?? null,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setComposerDraftRuntimeMode = useComposerDraftStore((store) => store.setRuntimeMode);
  const setComposerDraftInteractionMode = useComposerDraftStore(
    (store) => store.setInteractionMode,
  );
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSessionByLogicalProjectKey = useComposerDraftStore(
    (store) => store.getDraftSessionByLogicalProjectKey,
  );
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const promptRef = useRef("");
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const composerRef = useComposerHandleContext() ?? localComposerRef;
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [timelineAutoFollowTail, setTimelineAutoFollowTail] = useState(true);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [threadGoalDialog, setThreadGoalDialog] =
    useState<ThreadGoalDialogRequest>(CLOSED_THREAD_GOAL_DIALOG);
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<ChatMessage[]>([]);
  const [stickTimelineToEndRevision, setStickTimelineToEndRevision] = useState(0);
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  optimisticUserMessagesRef.current = optimisticUserMessages;
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, string | null>
  >({});
  const [isConnecting, _setIsConnecting] = useState(false);
  const [autoNudgePendingWrites, setAutoNudgePendingWrites] = useState<
    Record<
      string,
      {
        readonly kind: "mode" | "background" | "prompt" | "limits";
        readonly generation: number;
      }
    >
  >({});
  const autoNudgeWriteInFlightByScopeRef = useRef(
    new Map<
      string,
      {
        readonly kind: "mode" | "background" | "prompt" | "limits";
        readonly generation: number;
      }
    >(),
  );
  const autoNudgePendingWriteForContext = (
    scopeKey: string | null,
  ): {
    readonly kind: "mode" | "background" | "prompt" | "limits";
    readonly generation: number;
  } | null => (scopeKey ? (autoNudgePendingWrites[scopeKey] ?? null) : null);
  const autoNudgeWriteGenerationRef = useRef(0);
  const autoNudgeContextKeyRef = useRef<string | null>(null);
  const [autoNudgeActivityRevision, setAutoNudgeActivityRevision] = useState(0);
  const autoNudgeLedgerRef = useRef(getAutoNudgeTurnLedger());
  // Keep the latest settled terminal identity available to synchronous
  // composer handlers. A user can type before the completion effect has had
  // a chance to dispatch; that interaction still consumes this turn.
  const autoNudgeTerminalTurnKeyRef = useRef<string | null>(null);
  const cancelScheduledAutoNudge = useCallback((consumeScheduledTurn: boolean) => {
    const terminalTurnKey = autoNudgeTerminalTurnKeyRef.current;
    if (consumeScheduledTurn && terminalTurnKey) {
      autoNudgeLedgerRef.current.mark(terminalTurnKey);
    }
  }, []);
  const recordManualAutoNudgeActivity = useCallback(() => {
    consumeAutoNudgeTerminalForManualActivity(
      autoNudgeLedgerRef.current,
      autoNudgeTerminalTurnKeyRef.current,
    );
    cancelScheduledAutoNudge(true);
    setAutoNudgeActivityRevision((revision) => revision + 1);
  }, [cancelScheduledAutoNudge]);
  const [isRevertingCheckpoint, setIsRevertingCheckpoint] = useState(false);
  const [respondingRequestIds, setRespondingRequestIds] = useState<ApprovalRequestId[]>([]);
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    ApprovalRequestId[]
  >([]);
  const [pendingUserInputAnswersByRequestId, setPendingUserInputAnswersByRequestId] = useState<
    Record<string, Record<string, PendingUserInputDraftAnswer>>
  >({});
  const [pendingUserInputQuestionIndexByRequestId, setPendingUserInputQuestionIndexByRequestId] =
    useState<Record<string, number>>({});
  const [draftPlanSidebarOpenByThreadKey, setDraftPlanSidebarOpenByThreadKey] = useState<
    Record<string, boolean>
  >({});
  const viewportMatchesMobile = useMediaQuery("max-md");
  const isMobile = useIsMobile();
  // Desktop presentation owns a persistent inline workspace panel, even when
  // the window is narrower than the normal responsive breakpoint. A modal
  // sheet dismisses on an outside press, which made the Plan / Workflow panel
  // disappear whenever the operator returned to the chat. Mobile presentation
  // keeps the dismissible sheet so it does not permanently cover the thread.
  const shouldUsePlanSidebarSheet = isMobile;
  const hasOnScreenKeyboard = useHasOnScreenKeyboard();
  const draftPlanSidebarOpen =
    routeKind === "draft" ? draftPlanSidebarOpenByThreadKey[routeThreadKey] : undefined;
  const planSidebarOpenPreference =
    routeKind === "server" ? persistedPlanSidebarOpen : draftPlanSidebarOpen;
  const planSidebarOpen = planSidebarOpenPreference === true;
  // When set, the thread-change reset effect will open the sidebar instead of closing it.
  // Used by "Implement in a new thread" to carry the sidebar-open intent across navigation.
  const planSidebarOpenOnNextThreadRef = useRef(false);
  const [pullRequestDialogState, setPullRequestDialogState] =
    useState<PullRequestDialogState | null>(null);
  const [workspaceObservatoryOpen, setWorkspaceObservatoryOpen] = useState(false);
  const [attachmentPreviewHandoffByMessageId, setAttachmentPreviewHandoffByMessageId] = useState<
    Record<string, string[]>
  >({});
  const [pendingServerThreadEnvMode, setPendingServerThreadEnvMode] =
    useState<DraftThreadEnvMode | null>(null);
  const [pendingServerThreadBranch, setPendingServerThreadBranch] = useState<string | null>();
  const legendListRef = useRef<LegendListRef | null>(null);
  const isAtEndRef = useRef(true);
  const timelineUserScrollIntentSinceResetRef = useRef(false);
  const timelineUserScrollIntentSettleUntilMsRef = useRef(0);
  const timelineUserScrollIntentSettleTimeoutRef = useRef<number | null>(null);
  const timelineForcedScrollGenerationRef = useRef(0);
  const attachmentPreviewHandoffByMessageIdRef = useRef<Record<string, string[]>>({});
  const attachmentPreviewPromotionInFlightByMessageIdRef = useRef<Record<string, true>>({});
  const sendInFlightRef = useRef(false);
  const queueDispatchInFlightRef = useRef(false);
  const manualFollowUpEnqueueInFlightIdsRef = useRef(new Set<ManualFollowUpId>());
  const manualFollowUpActivationInFlightKeysRef = useRef(new Set<string>());
  const manualFollowUpCancellationInFlightKeysRef = useRef(new Set<string>());
  const manualFollowUpCancellationRequestedKeysRef = useRef(new Set<string>());
  const manualFollowUpCancellationCommandsRef = useRef(
    new Map<string, { readonly commandId: CommandId; readonly createdAt: string }>(),
  );
  const manualFollowUpCancellationRetryAfterMsRef = useRef(new Map<string, number>());
  const manualFollowUpDurablyReservedKeysRef = useRef(new Set<string>());
  const pendingManualFollowUpCancellationKeysRef = useRef(new Set<string>());
  const [manualFollowUpUiRevision, setManualFollowUpUiRevision] = useState(0);
  const [expandedDurableManualFollowUpIds, setExpandedDurableManualFollowUpIds] = useState<
    ReadonlySet<ManualFollowUpId>
  >(() => new Set());
  const claimedQueuedSteerItemIdsRef = useRef(new Set<string>());
  const pendingSteerDispatchByMessageIdRef = useRef<Record<string, PendingSteerDispatch>>({});
  const [pendingSteerDispatchByMessageId, setPendingSteerDispatchByMessageId] = useState<
    Record<string, PendingSteerDispatch>
  >({});
  const pendingSteerInterruptRecoveryByThreadIdRef = useRef<
    Record<string, PendingSteerInterruptRecovery>
  >({});
  const [pendingSteerInterruptRecoveryByThreadId, setPendingSteerInterruptRecoveryByThreadId] =
    useState<Record<string, PendingSteerInterruptRecovery>>({});
  // The main Stop control is not the queue row's interrupt-and-submit action.
  // Keep recovered and ordinary queued input available, but prevent the queue
  // watchdog from converting a user cancellation into a fresh provider turn.
  const [manualStopBarriers, setManualStopBarriers] = useState<Record<string, ManualStopBarrier>>(
    {},
  );
  const manualStopBarrierByThreadKeyRef = useRef(manualStopBarriers);
  const desktopDebugEnabled = useDesktopDebugEnabled();
  const [desktopDebugRevision, setDesktopDebugRevision] = useState(0);
  const lastDesktopDebugSnapshotPublishedAtMsRef = useRef(0);
  const desktopDebugSnapshotThrottleTimeoutRef = useRef<number | null>(null);
  const timelineScrollDebugSequenceRef = useRef(0);
  const timelineScrollDebugEventsRef = useRef<TimelineScrollDebugEvent[]>([]);
  const followUpQueueDebugRef = useRef({
    watchdogIntervalMs: FOLLOW_UP_QUEUE_WATCHDOG_INTERVAL_MS,
    watchdogTickCount: 0,
    lastTickAt: null as string | null,
    lastAttemptAt: null as string | null,
    lastAttemptSource: null as string | null,
    lastAttemptResult: null as string | null,
    lastAttemptThreadId: null as string | null,
    lastAttemptItemId: null as string | null,
  });
  const [dispatchGateRevision, setDispatchGateRevision] = useState(0);
  const setSendInFlight = useCallback((next: boolean) => {
    if (sendInFlightRef.current === next) return;
    sendInFlightRef.current = next;
    setDispatchGateRevision((revision) => revision + 1);
  }, []);
  const setQueueDispatchInFlight = useCallback((next: boolean) => {
    if (queueDispatchInFlightRef.current === next) return;
    queueDispatchInFlightRef.current = next;
    setDispatchGateRevision((revision) => revision + 1);
  }, []);
  const updatePendingSteerDispatches = useCallback(
    (
      updater: (
        current: Record<string, PendingSteerDispatch>,
      ) => Record<string, PendingSteerDispatch>,
    ) => {
      const current = pendingSteerDispatchByMessageIdRef.current;
      const next = updater(current);
      if (next === current) {
        return;
      }
      pendingSteerDispatchByMessageIdRef.current = next;
      setPendingSteerDispatchByMessageId(next);
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [desktopDebugEnabled],
  );
  const removePendingSteerDispatch = useCallback(
    (messageId: MessageId) => {
      updatePendingSteerDispatches((current) => {
        if (!(String(messageId) in current)) {
          return current;
        }
        const next = { ...current };
        delete next[String(messageId)];
        return next;
      });
    },
    [updatePendingSteerDispatches],
  );
  const updatePendingSteerInterruptRecoveries = useCallback(
    (
      updater: (
        current: Record<string, PendingSteerInterruptRecovery>,
      ) => Record<string, PendingSteerInterruptRecovery>,
    ) => {
      const current = pendingSteerInterruptRecoveryByThreadIdRef.current;
      const next = updater(current);
      if (next === current) {
        return;
      }
      pendingSteerInterruptRecoveryByThreadIdRef.current = next;
      setPendingSteerInterruptRecoveryByThreadId(next);
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [desktopDebugEnabled],
  );
  const updateManualStopBarrier = useCallback(
    (targetEnvironmentId: EnvironmentId, threadId: ThreadId, barrier: ManualStopBarrier | null) => {
      const threadKey = followUpThreadMapKey(targetEnvironmentId, threadId);
      const current = manualStopBarrierByThreadKeyRef.current;
      if (barrier === null) {
        if (!(threadKey in current)) {
          return;
        }
        const next = { ...current };
        delete next[threadKey];
        manualStopBarrierByThreadKeyRef.current = next;
      } else {
        manualStopBarrierByThreadKeyRef.current = {
          ...current,
          [threadKey]: barrier,
        };
      }
      // The queue needs a synchronous guard. Render that same snapshot so speed
      // suppression follows the guard without storing a second thread history.
      setManualStopBarriers(manualStopBarrierByThreadKeyRef.current);
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [desktopDebugEnabled],
  );
  useEffect(() => {
    if (!desktopDebugEnabled) {
      return;
    }

    const intervalId = window.setInterval(() => {
      setDesktopDebugRevision((revision) => revision + 1);
    }, DEBUG_RENDERER_HEARTBEAT_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [desktopDebugEnabled]);
  useEffect(
    () => () => {
      if (desktopDebugSnapshotThrottleTimeoutRef.current !== null) {
        window.clearTimeout(desktopDebugSnapshotThrottleTimeoutRef.current);
        desktopDebugSnapshotThrottleTimeoutRef.current = null;
      }
    },
    [],
  );
  const dispatchFollowUpTurnStartRef = useRef<((item: FollowUpQueueItem) => Promise<void>) | null>(
    null,
  );
  const dispatchProjectedManualFollowUpRef = useRef<
    | ((
        thread: Thread,
        item: ThreadManualFollowUp,
        source: string,
        activationMode: ManualFollowUpActivationMode,
      ) => Promise<void>)
    | null
  >(null);
  const dispatchManualFollowUpCancellationRef = useRef<
    | ((
        targetEnvironmentId: EnvironmentId,
        targetThreadId: ThreadId,
        followUpId: ManualFollowUpId,
      ) => Promise<boolean>)
    | null
  >(null);
  const dispatchQueuedSteerRetryRef = useRef<((item: FollowUpQueueItem) => Promise<void>) | null>(
    null,
  );
  const [followUpQueueByThreadId, setFollowUpQueueByThreadId] = useState<
    Record<string, FollowUpQueueItem[]>
  >({});
  const followUpQueueByThreadIdRef = useRef(followUpQueueByThreadId);
  followUpQueueByThreadIdRef.current = followUpQueueByThreadId;
  const [queuedFollowUpPendingDispatchByThreadId, setQueuedFollowUpPendingDispatchByThreadId] =
    useState<Record<string, QueuedFollowUpPendingDispatch>>({});
  const queuedFollowUpPendingDispatchByThreadIdRef = useRef<
    Record<string, QueuedFollowUpPendingDispatch>
  >(queuedFollowUpPendingDispatchByThreadId);
  queuedFollowUpPendingDispatchByThreadIdRef.current = queuedFollowUpPendingDispatchByThreadId;
  const manualFollowUpPriorityOwner = useRef<object>({}).current;
  const desktopDebugEnabledRef = useRef(desktopDebugEnabled);
  desktopDebugEnabledRef.current = desktopDebugEnabled;

  const fallbackDraftProjectRef = draftThread
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useStore(
    useMemo(() => createProjectSelectorByRef(fallbackDraftProjectRef), [fallbackDraftProjectRef]),
  );
  const localDraftError =
    routeKind === "server" && serverThread
      ? null
      : ((draftId ? localDraftErrorsByDraftId[draftId] : null) ?? null);
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread(
            threadId,
            draftThread,
            fallbackDraftProject?.defaultModelSelection ?? {
              instanceId: ProviderInstanceId.make("codex"),
              model: DEFAULT_MODEL,
            },
            localDraftError,
          )
        : undefined,
    [draftThread, fallbackDraftProject?.defaultModelSelection, localDraftError, threadId],
  );
  const isServerThread = routeKind === "server" && serverThread !== undefined;
  const activeThread = isServerThread ? serverThread : localDraftThread;
  const runtimeMode = composerRuntimeMode ?? activeThread?.runtimeMode ?? DEFAULT_RUNTIME_MODE;
  const interactionMode =
    composerInteractionMode ?? activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = isLocalDraftThread;
  const diffOpen = rawSearch.diff === "1";
  // Compute the list of environments this logical project spans, used to
  // drive the environment picker in BranchToolbar.
  const allProjects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const allThreads = useStore(useShallow(selectThreadsAcrossEnvironments));
  const allThreadShells = useStore(useShallow(selectThreadShellsAcrossEnvironments));
  const activeThreadId = activeThread?.id ?? null;
  const autoNudgeMode: AutoNudgeMode = activeAutoNudgeConfig?.mode ?? "off";
  const autoNudgeContextKey =
    isServerThread && activeThread
      ? scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id))
      : null;
  autoNudgeContextKeyRef.current = autoNudgeContextKey;
  const autoNudgePendingWrite = autoNudgePendingWriteForContext(autoNudgeContextKey);
  const autoNudgeArming = autoNudgePendingWrite !== null;
  const recordFollowUpQueueDebugAttempt = useCallback(
    (
      source: string,
      result: string,
      details: { readonly threadId?: ThreadId | null; readonly itemId?: string | null } = {},
    ) => {
      const now = new Date().toISOString();
      followUpQueueDebugRef.current = {
        ...followUpQueueDebugRef.current,
        watchdogTickCount:
          source === "watchdog"
            ? followUpQueueDebugRef.current.watchdogTickCount + 1
            : followUpQueueDebugRef.current.watchdogTickCount,
        lastTickAt: source === "watchdog" ? now : followUpQueueDebugRef.current.lastTickAt,
        lastAttemptAt: now,
        lastAttemptSource: source,
        lastAttemptResult: result,
        lastAttemptThreadId: details.threadId ?? activeThreadId,
        lastAttemptItemId: details.itemId ?? null,
      };
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [activeThreadId, desktopDebugEnabled],
  );
  const knownScopedThreadKeys = useMemo(
    () =>
      new Set(allThreads.map((thread) => followUpThreadMapKey(thread.environmentId, thread.id))),
    [allThreads],
  );
  const previousActiveThreadRef = useRef<ScopedThreadRef | null>(null);
  useEffect(() => {
    if (!activeThread) {
      return;
    }

    const activeRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const previousActiveRef = previousActiveThreadRef.current;
    previousActiveThreadRef.current = activeRef;

    setFollowUpQueueByThreadId((existing) =>
      rekeyQueuedFollowUpsForActiveThread<EnvironmentId, ThreadId, FollowUpQueueItem>({
        queuesByThreadKey: existing,
        activeTarget: activeRef,
        activeThreadIsServerBacked: isServerThread,
        previousActiveTarget: previousActiveRef,
        knownThreadKeys: knownScopedThreadKeys,
      }),
    );
  }, [activeThread, isServerThread, knownScopedThreadKeys]);
  useEffect(() => {
    const threadsByKey = new Map(
      allThreads.map((thread) => [followUpThreadMapKey(thread.environmentId, thread.id), thread]),
    );
    const current = followUpQueueByThreadIdRef.current;
    let next: Record<string, FollowUpQueueItem[]> | null = null;
    const expandedIds = new Set<ManualFollowUpId>();

    for (const [threadKey, items] of Object.entries(current)) {
      const projectedItemsById = new Map(
        (threadsByKey.get(threadKey)?.manualFollowUps ?? EMPTY_MANUAL_FOLLOW_UPS).map((item) => [
          item.id,
          item,
        ]),
      );
      const projectedMessages = threadsByKey.get(threadKey)?.messages ?? [];
      const retained: FollowUpQueueItem[] = [];
      let removedAny = false;
      for (const item of items) {
        const projectedItem = projectedItemsById.get(item.id);
        if (
          shouldRetainLocalFollowUpShadow({
            messageId: item.messageId,
            projectedStatus: projectedItem?.status ?? null,
            projectedMessages,
          })
        ) {
          retained.push(item);
          continue;
        }
        removedAny = true;
        manualFollowUpEnqueueInFlightIdsRef.current.delete(item.id);
        if (item.expanded) {
          expandedIds.add(item.id);
        }
        revokeQueuedFollowUpPreviewUrls(item);
      }
      if (!removedAny) {
        continue;
      }
      next ??= { ...current };
      if (retained.length === 0) {
        delete next[threadKey];
      } else {
        next[threadKey] = retained;
      }
    }

    if (next !== null) {
      followUpQueueByThreadIdRef.current = next;
      setFollowUpQueueByThreadId(next);
    }
    if (expandedIds.size > 0) {
      setExpandedDurableManualFollowUpIds((existing) => {
        const nextExpanded = new Set(existing);
        for (const id of expandedIds) {
          nextExpanded.add(id);
        }
        return nextExpanded;
      });
    }
  }, [allThreads]);
  useEffect(() => {
    const queuedKeys = new Set<string>();
    const cancelableKeys = new Set<string>();
    const projectedKeys = new Set<string>();
    const localKeys = new Set(
      Object.values(followUpQueueByThreadIdRef.current).flatMap((items) =>
        items.map((item) => manualFollowUpMapKey(item.environmentId, item.threadId, item.id)),
      ),
    );
    for (const thread of allThreads) {
      for (const item of thread.manualFollowUps) {
        const itemKey = manualFollowUpMapKey(thread.environmentId, thread.id, item.id);
        projectedKeys.add(itemKey);
        manualFollowUpDurablyReservedKeysRef.current.add(itemKey);
        if (item.status === "queued") {
          queuedKeys.add(itemKey);
        }
        if (item.status !== "handoff") {
          cancelableKeys.add(itemKey);
          if (manualFollowUpCancellationRequestedKeysRef.current.has(itemKey)) {
            void dispatchManualFollowUpCancellationRef.current?.(
              thread.environmentId,
              thread.id,
              item.id,
            );
          }
        }
      }
    }
    let changed = false;
    for (const key of manualFollowUpActivationInFlightKeysRef.current) {
      if (!queuedKeys.has(key)) {
        manualFollowUpActivationInFlightKeysRef.current.delete(key);
        changed = true;
      }
    }
    for (const key of pendingManualFollowUpCancellationKeysRef.current) {
      if (!cancelableKeys.has(key)) {
        pendingManualFollowUpCancellationKeysRef.current.delete(key);
        changed = true;
      }
    }
    for (const key of manualFollowUpDurablyReservedKeysRef.current) {
      if (
        !projectedKeys.has(key) &&
        !localKeys.has(key) &&
        !manualFollowUpCancellationRequestedKeysRef.current.has(key)
      ) {
        manualFollowUpDurablyReservedKeysRef.current.delete(key);
      }
    }
    if (changed) {
      setManualFollowUpUiRevision((revision) => revision + 1);
    }
  }, [allThreads]);
  const activeLatestTurn = activeThread?.latestTurn ?? null;
  const recordTimelineScrollDebugEvent = useCallback((input: TimelineScrollDebugEventInput) => {
    if (!desktopDebugEnabledRef.current) {
      return;
    }

    const event: TimelineScrollDebugEvent = {
      ...input,
      sequence: timelineScrollDebugSequenceRef.current + 1,
      capturedAt: new Date().toISOString(),
    };
    timelineScrollDebugSequenceRef.current = event.sequence;
    timelineScrollDebugEventsRef.current = [
      ...timelineScrollDebugEventsRef.current.slice(1 - DEBUG_TIMELINE_SCROLL_EVENT_LIMIT),
      event,
    ];
    setDesktopDebugRevision((revision) => revision + 1);
  }, []);
  const recordChatViewTimelineScrollDebugEvent = useCallback(
    (reason: string, details?: Record<string, unknown>) => {
      recordTimelineScrollDebugEvent({
        source: "ChatView",
        reason,
        activeThreadId,
        activeTurnId: activeLatestTurn?.turnId ?? null,
        ...(details ? { details } : {}),
      });
    },
    [activeLatestTurn?.turnId, activeThreadId, recordTimelineScrollDebugEvent],
  );
  useEffect(() => {
    if (Object.keys(pendingSteerDispatchByMessageIdRef.current).length === 0) {
      return;
    }

    for (const thread of allThreads) {
      for (const activity of thread.activities) {
        const retryableFailure = readRetryableSteerFailure(activity);
        if (retryableFailure === null) {
          continue;
        }
        const pending =
          pendingSteerDispatchByMessageIdRef.current[String(retryableFailure.messageId)];
        if (!pending) {
          continue;
        }

        const queuedItem: FollowUpQueueItem = {
          ...pending.snapshot,
          images: pending.snapshot.images.map(cloneComposerImageForRetry),
          id: newManualFollowUpId(),
          messageId: newMessageId(),
          reservationCommandId: newCommandId(),
          enqueueCommandId: newCommandId(),
          enqueueStatus: "pending",
          enqueueRetryAfterMs: 0,
          titleSeed: thread.title,
          environmentId: pending.environmentId,
          threadId: pending.threadId,
          serverHandoffTarget: null,
          queuedAt: activity.createdAt,
          expanded: false,
          blockedReason: null,
          automaticSteerRetry:
            retryableFailure.turnKind === null
              ? null
              : {
                  nonSteerableTurnKind: retryableFailure.turnKind,
                  sourceMessageId: retryableFailure.messageId,
                },
        };
        removePendingSteerDispatch(retryableFailure.messageId);
        setOptimisticUserMessages((existing) => {
          const removed = existing.filter((message) => message.id === retryableFailure.messageId);
          for (const message of removed) {
            revokeUserMessagePreviewUrls(message);
          }
          return existing.filter((message) => message.id !== retryableFailure.messageId);
        });

        setFollowUpQueueByThreadId((existing) => ({
          ...existing,
          [followUpThreadMapKey(pending.environmentId, pending.threadId)]: [
            queuedItem,
            ...(existing[followUpThreadMapKey(pending.environmentId, pending.threadId)] ??
              EMPTY_FOLLOW_UP_QUEUE),
          ],
        }));
      }
    }
  }, [allThreads, removePendingSteerDispatch, setFollowUpQueueByThreadId]);
  useEffect(() => {
    const recoveries = Object.values(pendingSteerInterruptRecoveryByThreadId);
    if (recoveries.length === 0) {
      return;
    }

    const threadsById = new Map(
      allThreads.map((thread) => [followUpThreadMapKey(thread.environmentId, thread.id), thread]),
    );

    for (const recovery of recoveries) {
      const recoveryKey = followUpThreadMapKey(recovery.environmentId, recovery.threadId);
      const thread = threadsById.get(recoveryKey);
      if (thread === undefined) {
        continue;
      }

      if (threadHasProviderInterruptFailedForRecovery(thread, recovery)) {
        recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "provider-interrupt-failed", {
          threadId: recovery.threadId,
        });
        updatePendingSteerInterruptRecoveries((current) => {
          if (!(recoveryKey in current)) {
            return current;
          }
          const next = { ...current };
          delete next[recoveryKey];
          return next;
        });
        continue;
      }

      if (!threadHasProviderInterruptCompletedForRecovery(thread, recovery)) {
        continue;
      }

      const pendingSteers = recovery.pendingMessageIds
        .map((messageId) => pendingSteerDispatchByMessageIdRef.current[String(messageId)])
        .filter((pending): pending is PendingSteerDispatch => pending !== undefined);
      const merged = mergePendingSteerSnapshotsForInterruptedTurn(
        pendingSteers.map((pending) => pending.snapshot),
      );

      updatePendingSteerInterruptRecoveries((current) => {
        if (!(recoveryKey in current)) {
          return current;
        }
        const next = { ...current };
        delete next[recoveryKey];
        return next;
      });

      if (merged === null || (merged.promptText.length === 0 && merged.images.length === 0)) {
        recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "no-pending-steers-to-replay", {
          threadId: recovery.threadId,
        });
        continue;
      }
      const firstPendingSteer = pendingSteers[0];
      if (firstPendingSteer === undefined) {
        recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "pending-steers-already-clear", {
          threadId: recovery.threadId,
        });
        continue;
      }
      const queuedItem: FollowUpQueueItem = {
        ...firstPendingSteer.snapshot,
        promptText: merged.promptText,
        // The merge helper already creates the queue-owned blob previews.
        // Cloning again here would orphan one object URL per attachment.
        images: merged.images,
        id: newManualFollowUpId(),
        messageId: newMessageId(),
        reservationCommandId: newCommandId(),
        enqueueCommandId: newCommandId(),
        enqueueStatus: "pending",
        enqueueRetryAfterMs: 0,
        titleSeed: thread.title,
        environmentId: recovery.environmentId,
        threadId: recovery.threadId,
        serverHandoffTarget: null,
        queuedAt: new Date().toISOString(),
        expanded: false,
        blockedReason: null,
      };

      updatePendingSteerDispatches((current) => {
        let next: Record<string, PendingSteerDispatch> | null = null;
        for (const messageId of recovery.pendingMessageIds) {
          if (!(String(messageId) in current)) {
            continue;
          }
          next ??= { ...current };
          delete next[String(messageId)];
        }
        return next ?? current;
      });
      setOptimisticUserMessages((existing) => {
        const pendingIds = new Set(recovery.pendingMessageIds.map(String));
        const removed = existing.filter((message) => pendingIds.has(String(message.id)));
        for (const message of removed) {
          revokeUserMessagePreviewUrls(message);
        }
        return existing.filter((message) => !pendingIds.has(String(message.id)));
      });

      // This mirrors upstream Codex TUI's Esc path: once the interrupted turn
      // reaches the UI, drain all pending steers and submit the merged steer
      // before ordinary queued follow-ups. The provider has already cleared its
      // pending input by this point, so the replay cannot duplicate an ACKed
      // steer still waiting inside Codex.
      setFollowUpQueueByThreadId((existing) => ({
        ...existing,
        [recoveryKey]: [queuedItem, ...(existing[recoveryKey] ?? EMPTY_FOLLOW_UP_QUEUE)],
      }));
      recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "requeued-merged-steers", {
        threadId: recovery.threadId,
        itemId: queuedItem.id,
      });
    }
  }, [
    allThreads,
    pendingSteerInterruptRecoveryByThreadId,
    recordFollowUpQueueDebugAttempt,
    setFollowUpQueueByThreadId,
    updatePendingSteerDispatches,
    updatePendingSteerInterruptRecoveries,
  ]);
  useEffect(() => {
    if (Object.keys(pendingSteerDispatchByMessageId).length === 0) {
      return;
    }

    const threadsById = new Map(
      allThreads.map((thread) => [followUpThreadMapKey(thread.environmentId, thread.id), thread]),
    );
    updatePendingSteerDispatches((current) => {
      let next: Record<string, PendingSteerDispatch> | null = null;
      for (const [messageId, pending] of Object.entries(current)) {
        const pendingThreadKey = followUpThreadMapKey(pending.environmentId, pending.threadId);
        const thread = threadsById.get(pendingThreadKey);
        const interruptRecovery =
          pendingSteerInterruptRecoveryByThreadIdRef.current[pendingThreadKey];
        if (
          interruptRecovery?.pendingMessageIds.some((pendingMessageId) => {
            return String(pendingMessageId) === messageId;
          }) === true
        ) {
          continue;
        }
        if (thread === undefined || !threadHasResolvedPendingSteer(thread, pending)) {
          continue;
        }
        next ??= { ...current };
        delete next[messageId];
      }
      return next ?? current;
    });
  }, [
    allThreads,
    pendingSteerDispatchByMessageId,
    pendingSteerInterruptRecoveryByThreadId,
    updatePendingSteerDispatches,
  ]);
  const threadPlanCatalog = useThreadPlanCatalog(
    useMemo(() => {
      const threadIds: ThreadId[] = [];
      if (activeThread?.id) {
        threadIds.push(activeThread.id);
      }
      const sourceThreadId = activeLatestTurn?.sourceProposedPlan?.threadId;
      if (sourceThreadId && sourceThreadId !== activeThread?.id) {
        threadIds.push(sourceThreadId);
      }
      return threadIds;
    }, [activeLatestTurn?.sourceProposedPlan?.threadId, activeThread?.id]),
  );
  const latestTurnSettled = isLatestTurnSettled(activeLatestTurn, activeThread?.session ?? null);
  const activeProjectRef = activeThread
    ? scopeProjectRef(activeThread.environmentId, activeThread.projectId)
    : null;
  const activeProject = useStore(
    useMemo(() => createProjectSelectorByRef(activeProjectRef), [activeProjectRef]),
  );

  useEffect(() => {
    if (routeKind !== "server") {
      return;
    }
    return retainThreadDetailSubscription(environmentId, threadId);
  }, [environmentId, routeKind, threadId]);

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironmentLabel = readPrimaryEnvironmentDescriptor()?.label ?? null;
  const activeEnvironmentUnavailable = false;
  const activeEnvironmentUnavailableLabel: string | null = null;
  const activeEnvironmentUnavailableState: EnvironmentUnavailableState | null = null;
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const logicalProjectEnvironments = useMemo(() => {
    if (!activeProject) return [];
    const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
    const memberProjects = allProjects.filter(
      (p) => deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) === logicalKey,
    );
    const seen = new Set<string>();
    const envs: Array<{
      environmentId: EnvironmentId;
      projectId: ProjectId;
      label: string;
      isPrimary: boolean;
    }> = [];
    for (const p of memberProjects) {
      if (seen.has(p.environmentId)) continue;
      seen.add(p.environmentId);
      const isPrimary = p.environmentId === primaryEnvironmentId;
      const label = resolveEnvironmentOptionLabel({
        isPrimary,
        environmentId: p.environmentId,
        runtimeLabel: isPrimary ? primaryEnvironmentLabel : null,
      });
      envs.push({
        environmentId: p.environmentId,
        projectId: p.id,
        label,
        isPrimary,
      });
    }
    // Sort: primary first, then alphabetical
    envs.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return envs;
  }, [
    activeProject,
    allProjects,
    projectGroupingSettings,
    primaryEnvironmentId,
    primaryEnvironmentLabel,
  ]);
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;

  const openPullRequestDialog = useCallback(
    (reference?: string) => {
      if (!canCheckoutPullRequestIntoThread) {
        return;
      }
      setPullRequestDialogState({
        initialReference: reference ?? null,
        key: Date.now(),
      });
    },
    [canCheckoutPullRequestIntoThread],
  );

  const closePullRequestDialog = useCallback(() => {
    setPullRequestDialogState(null);
  }, []);

  const openOrReuseProjectDraftThread = useCallback(
    async (input: { branch: string; worktreePath: string | null; envMode: DraftThreadEnvMode }) => {
      if (!activeProject) {
        throw new Error("No active project is available for this pull request.");
      }
      const activeProjectRef = scopeProjectRef(activeProject.environmentId, activeProject.id);
      const logicalProjectKey = deriveLogicalProjectKeyFromSettings(
        activeProject,
        projectGroupingSettings,
      );
      const storedDraftSession = getDraftSessionByLogicalProjectKey(logicalProjectKey);
      if (storedDraftSession) {
        setDraftThreadContext(storedDraftSession.draftId, input);
        setLogicalProjectDraftThreadId(
          logicalProjectKey,
          activeProjectRef,
          storedDraftSession.draftId,
          {
            threadId: storedDraftSession.threadId,
            ...input,
          },
        );
        if (routeKind !== "draft" || draftId !== storedDraftSession.draftId) {
          await navigate({
            to: "/draft/$draftId",
            params: buildDraftThreadRouteParams(storedDraftSession.draftId),
          });
        }
        return storedDraftSession.threadId;
      }

      const activeDraftSession = routeKind === "draft" && draftId ? getDraftSession(draftId) : null;
      if (
        !isServerThread &&
        activeDraftSession?.logicalProjectKey === logicalProjectKey &&
        draftId
      ) {
        setDraftThreadContext(draftId, input);
        setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, draftId, {
          threadId: activeDraftSession.threadId,
          createdAt: activeDraftSession.createdAt,
          runtimeMode: activeDraftSession.runtimeMode,
          interactionMode: activeDraftSession.interactionMode,
          ...input,
        });
        return activeDraftSession.threadId;
      }

      const nextDraftId = newDraftId();
      const nextThreadId = newThreadId();
      setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, nextDraftId, {
        threadId: nextThreadId,
        createdAt: new Date().toISOString(),
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        ...input,
      });
      await navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(nextDraftId),
      });
      return nextThreadId;
    },
    [
      activeProject,
      draftId,
      getDraftSession,
      getDraftSessionByLogicalProjectKey,
      isServerThread,
      navigate,
      projectGroupingSettings,
      routeKind,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
    ],
  );

  const handlePreparedPullRequestThread = useCallback(
    async (input: { branch: string; worktreePath: string | null }) => {
      await openOrReuseProjectDraftThread({
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.worktreePath ? "worktree" : "local",
      });
    },
    [openOrReuseProjectDraftThread],
  );

  useEffect(() => {
    if (!serverThread?.id) return;
    if (!latestTurnSettled) return;
    if (!activeLatestTurn?.completedAt) return;
    const turnCompletedAt = Date.parse(activeLatestTurn.completedAt);
    if (Number.isNaN(turnCompletedAt)) return;
    const lastVisitedAt = activeThreadLastVisitedAt ? Date.parse(activeThreadLastVisitedAt) : NaN;
    if (!Number.isNaN(lastVisitedAt) && lastVisitedAt >= turnCompletedAt) return;

    markThreadVisited(
      scopedThreadKey(scopeThreadRef(serverThread.environmentId, serverThread.id)),
      activeLatestTurn.completedAt,
    );
  }, [
    activeLatestTurn?.completedAt,
    activeThreadLastVisitedAt,
    latestTurnSettled,
    markThreadVisited,
    serverThread?.environmentId,
    serverThread?.id,
  ]);

  const selectedProviderByThreadId = composerActiveProvider ?? null;
  const threadProvider =
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
  });
  const primaryServerConfig = useServerConfig();
  const serverConfig = primaryServerConfig;
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig);
  const versionMismatchDismissKey =
    versionMismatch && activeThread
      ? buildVersionMismatchDismissalKey(activeThread.environmentId, versionMismatch)
      : null;
  const [dismissedVersionMismatchKey, setDismissedVersionMismatchKey] = useState<string | null>(
    null,
  );
  const versionMismatchDismissed =
    versionMismatchDismissKey === dismissedVersionMismatchKey ||
    isVersionMismatchDismissed(versionMismatchDismissKey);
  const showVersionMismatchBanner =
    versionMismatch !== null && versionMismatchDismissKey !== null && !versionMismatchDismissed;
  const versionMismatchServerLabel = "server";
  const composerBannerItems = useMemo<ComposerBannerStackItem[]>(() => {
    const items: ComposerBannerStackItem[] = [];
    if (showVersionMismatchBanner && versionMismatch && versionMismatchDismissKey) {
      items.push({
        id: `version-mismatch:${versionMismatchDismissKey}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: "Client and server versions differ",
        description: (
          <>
            Client {versionMismatch.clientVersion} is connected to {versionMismatchServerLabel}{" "}
            {versionMismatch.serverVersion}. Sync them if RPC calls or reconnects fail.
          </>
        ),
        dismissLabel: "Dismiss version mismatch warning",
        onDismiss: () => {
          dismissVersionMismatch(versionMismatchDismissKey);
          setDismissedVersionMismatchKey(versionMismatchDismissKey);
        },
      });
    }
    return items;
  }, [
    showVersionMismatchBanner,
    versionMismatch,
    versionMismatchDismissKey,
    versionMismatchServerLabel,
  ]);
  const providerStatuses = serverConfig?.providers ?? EMPTY_PROVIDERS;
  const unlockedSelectedProvider = resolveSelectableProvider(
    providerStatuses,
    selectedProviderByThreadId ?? threadProvider ?? ProviderDriverKind.make("codex"),
  );
  const selectedProvider: ProviderDriverKind = lockedProvider ?? unlockedSelectedProvider;
  const phase = derivePhase(activeThread?.session ?? null);
  const isProviderConnecting = phase === "connecting";
  const isComposerConnecting = isConnecting || isProviderConnecting;
  const threadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  const activeSession = activeThread?.session ?? null;
  const rateStoppedTurnId = activeThread
    ? manualStopBarriers[followUpThreadMapKey(activeThread.environmentId, activeThread.id)]
        ?.interruptedTurnId
    : undefined;
  const generationRate = useMemo(
    () =>
      rateStoppedTurnId === activeLatestTurn?.turnId
        ? null
        : deriveGenerationRate(threadActivities, activeSession, activeLatestTurn),
    [activeLatestTurn, activeSession, rateStoppedTurnId, threadActivities],
  );
  const workLogEntries = useMemo(
    () =>
      deriveWorkLogEntries(threadActivities, activeLatestTurn?.turnId ?? undefined, {
        includeResumeClosures: true,
      }),
    [activeLatestTurn?.turnId, threadActivities],
  );
  const latestTurnHasToolActivity = useMemo(
    () => hasToolActivityForTurn(threadActivities, activeLatestTurn?.turnId),
    [activeLatestTurn?.turnId, threadActivities],
  );
  const pendingApprovals = useMemo(
    () => derivePendingApprovals(threadActivities),
    [threadActivities],
  );
  const pendingUserInputs = useMemo(
    () => derivePendingUserInputs(threadActivities),
    [threadActivities],
  );
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingDraftAnswers = useMemo(
    () =>
      activePendingUserInput
        ? (pendingUserInputAnswersByRequestId[activePendingUserInput.requestId] ??
          EMPTY_PENDING_USER_INPUT_ANSWERS)
        : EMPTY_PENDING_USER_INPUT_ANSWERS,
    [activePendingUserInput, pendingUserInputAnswersByRequestId],
  );
  const activePendingQuestionIndex = activePendingUserInput
    ? (pendingUserInputQuestionIndexByRequestId[activePendingUserInput.requestId] ?? 0)
    : 0;
  const activePendingProgress = useMemo(
    () =>
      activePendingUserInput
        ? derivePendingUserInputProgress(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
            activePendingQuestionIndex,
          )
        : null,
    [activePendingDraftAnswers, activePendingQuestionIndex, activePendingUserInput],
  );
  const activePendingResolvedAnswers = useMemo(
    () =>
      activePendingUserInput
        ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingDraftAnswers)
        : null,
    [activePendingDraftAnswers, activePendingUserInput],
  );
  const activePendingIsResponding = activePendingUserInput
    ? respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;
  const activeProposedPlan = useMemo(() => {
    if (!latestTurnSettled) {
      return null;
    }
    return findLatestProposedPlan(
      activeThread?.proposedPlans ?? [],
      activeLatestTurn?.turnId ?? null,
    );
  }, [activeLatestTurn?.turnId, activeThread?.proposedPlans, latestTurnSettled]);
  const sidebarProposedPlan = useMemo(
    () =>
      findSidebarProposedPlan({
        threads: threadPlanCatalog,
        latestTurn: activeLatestTurn,
        latestTurnSettled,
        threadId: activeThread?.id ?? null,
      }),
    [activeLatestTurn, activeThread?.id, latestTurnSettled, threadPlanCatalog],
  );
  const activePlan = useMemo(
    () => deriveActivePlanState(threadActivities, activeLatestTurn?.turnId ?? undefined),
    [activeLatestTurn?.turnId, threadActivities],
  );
  const workflowSnapshot = useMemo(
    () =>
      deriveWorkflowProjection({
        activities: threadActivities,
        turnId: activeLatestTurn?.turnId ?? null,
        providerName: activeThread?.session?.provider ?? selectedProvider,
        modelName: activeThread?.modelSelection.model ?? null,
      }),
    [
      activeLatestTurn?.turnId,
      activeThread?.modelSelection.model,
      activeThread?.session?.provider,
      selectedProvider,
      threadActivities,
    ],
  );
  const hasPlanSidebarContent = Boolean(activeThread);
  const planSidebarLabel = sidebarProposedPlan || interactionMode === "plan" ? "Plan" : "Tasks";
  const workflowObservatoryAvailable =
    serverConfig?.ambientExperienceCapabilities.workflowObservatory === true &&
    settings.workflowObservatoryEnabled;
  const rightPanelTab: RightPanelTab = !workflowObservatoryAvailable
    ? "plan"
    : (persistedRightPanelTab ?? (activePlan || sidebarProposedPlan ? "plan" : "workflow"));
  const handleRightPanelTabChange = useCallback(
    (tab: RightPanelTab) => setPersistedRightPanelTab(routeThreadKey, tab),
    [routeThreadKey, setPersistedRightPanelTab],
  );
  const handleWorkflowNodeExpandedChange = useCallback(
    (nodeId: string, expanded: boolean) =>
      setPersistedWorkflowNodeExpanded(routeThreadKey, nodeId, expanded),
    [routeThreadKey, setPersistedWorkflowNodeExpanded],
  );
  const showPlanFollowUpPrompt =
    pendingUserInputs.length === 0 &&
    interactionMode === "plan" &&
    latestTurnSettled &&
    hasActionableProposedPlan(activeProposedPlan);
  const activePendingApproval = pendingApprovals[0] ?? null;
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isPreparingWorktree,
    isSendBusy,
    serverAcknowledgedLocalDispatch,
  } = useLocalDispatchState({
    activeThread,
    activeLatestTurn,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError: activeThread?.error,
  });
  useEffect(() => {
    if (serverAcknowledgedLocalDispatch) {
      setSendInFlight(false);
      setQueueDispatchInFlight(false);
    }
  }, [serverAcknowledgedLocalDispatch, setQueueDispatchInFlight, setSendInFlight]);
  const isWorking =
    phase === "running" || isSendBusy || isComposerConnecting || isRevertingCheckpoint;
  const activeWorkStartedAt = deriveActiveWorkStartedAt(
    activeLatestTurn,
    activeThread?.session ?? null,
    localDispatchStartedAt,
  );
  useEffect(() => {
    attachmentPreviewHandoffByMessageIdRef.current = attachmentPreviewHandoffByMessageId;
  }, [attachmentPreviewHandoffByMessageId]);
  const clearAttachmentPreviewHandoff = useCallback(
    (messageId: MessageId, previewUrls?: ReadonlyArray<string>) => {
      delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
      const currentPreviewUrls =
        previewUrls ?? attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
      setAttachmentPreviewHandoffByMessageId((existing) => {
        if (!(messageId in existing)) {
          return existing;
        }
        const next = { ...existing };
        delete next[messageId];
        attachmentPreviewHandoffByMessageIdRef.current = next;
        return next;
      });
      for (const previewUrl of currentPreviewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    },
    [],
  );
  const clearAttachmentPreviewHandoffs = useCallback(() => {
    attachmentPreviewPromotionInFlightByMessageIdRef.current = {};
    for (const previewUrls of Object.values(attachmentPreviewHandoffByMessageIdRef.current)) {
      for (const previewUrl of previewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    attachmentPreviewHandoffByMessageIdRef.current = {};
    setAttachmentPreviewHandoffByMessageId({});
  }, []);
  useEffect(() => {
    return () => {
      clearAttachmentPreviewHandoffs();
      for (const message of optimisticUserMessagesRef.current) {
        revokeUserMessagePreviewUrls(message);
      }
      for (const items of Object.values(followUpQueueByThreadIdRef.current)) {
        for (const item of items) {
          revokeQueuedFollowUpPreviewUrls(item);
        }
      }
    };
  }, [clearAttachmentPreviewHandoffs]);
  const handoffAttachmentPreviews = useCallback((messageId: MessageId, previewUrls: string[]) => {
    if (previewUrls.length === 0) return;

    const previousPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
    for (const previewUrl of previousPreviewUrls) {
      if (!previewUrls.includes(previewUrl)) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    setAttachmentPreviewHandoffByMessageId((existing) => {
      const next = {
        ...existing,
        [messageId]: previewUrls,
      };
      attachmentPreviewHandoffByMessageIdRef.current = next;
      return next;
    });
  }, []);
  const serverMessages = activeThread?.messages;
  useEffect(() => {
    if (typeof Image === "undefined" || !serverMessages || serverMessages.length === 0) {
      return;
    }

    const cleanups: Array<() => void> = [];

    for (const [messageId, handoffPreviewUrls] of Object.entries(
      attachmentPreviewHandoffByMessageId,
    )) {
      if (attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId]) {
        continue;
      }

      const serverMessage = serverMessages.find(
        (message) => message.id === messageId && message.role === "user",
      );
      if (!serverMessage?.attachments || serverMessage.attachments.length === 0) {
        continue;
      }

      const serverPreviewUrls = serverMessage.attachments.flatMap((attachment) =>
        attachment.type === "image" && attachment.previewUrl ? [attachment.previewUrl] : [],
      );
      if (
        serverPreviewUrls.length === 0 ||
        serverPreviewUrls.length !== handoffPreviewUrls.length ||
        serverPreviewUrls.some((previewUrl) => previewUrl.startsWith("blob:"))
      ) {
        continue;
      }

      attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId] = true;

      let cancelled = false;
      const imageInstances: HTMLImageElement[] = [];

      const preloadServerPreviews = Promise.all(
        serverPreviewUrls.map(
          (previewUrl) =>
            new Promise<void>((resolve, reject) => {
              const image = new Image();
              imageInstances.push(image);
              const handleLoad = () => resolve();
              const handleError = () =>
                reject(new Error(`Failed to load server preview for ${messageId}.`));
              image.addEventListener("load", handleLoad, { once: true });
              image.addEventListener("error", handleError, { once: true });
              image.src = previewUrl;
            }),
        ),
      );

      void preloadServerPreviews
        .then(() => {
          if (cancelled) {
            return;
          }
          clearAttachmentPreviewHandoff(messageId as MessageId, handoffPreviewUrls);
        })
        .catch(() => {
          if (!cancelled) {
            delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
          }
        });

      cleanups.push(() => {
        cancelled = true;
        delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
        for (const image of imageInstances) {
          image.src = "";
        }
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [attachmentPreviewHandoffByMessageId, clearAttachmentPreviewHandoff, serverMessages]);
  const timelineMessages = useMemo(() => {
    const messages = serverMessages ?? [];
    const serverMessagesWithPreviewHandoff =
      Object.keys(attachmentPreviewHandoffByMessageId).length === 0
        ? messages
        : // Spread only fires for the few messages that actually changed;
          // unchanged ones early-return their original reference.
          // In-place mutation would break React's immutable state contract.
          // oxlint-disable-next-line no-map-spread
          messages.map((message) => {
            if (
              message.role !== "user" ||
              !message.attachments ||
              message.attachments.length === 0
            ) {
              return message;
            }
            const handoffPreviewUrls = attachmentPreviewHandoffByMessageId[message.id];
            if (!handoffPreviewUrls || handoffPreviewUrls.length === 0) {
              return message;
            }

            let changed = false;
            let imageIndex = 0;
            const attachments = message.attachments.map((attachment) => {
              if (attachment.type !== "image") {
                return attachment;
              }
              const handoffPreviewUrl = handoffPreviewUrls[imageIndex];
              imageIndex += 1;
              if (!handoffPreviewUrl || attachment.previewUrl === handoffPreviewUrl) {
                return attachment;
              }
              changed = true;
              return {
                ...attachment,
                previewUrl: handoffPreviewUrl,
              };
            });

            return changed ? { ...message, attachments } : message;
          });

    if (optimisticUserMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    const serverIds = new Set(serverMessagesWithPreviewHandoff.map((message) => message.id));
    const pendingMessages = optimisticUserMessages.filter((message) => !serverIds.has(message.id));
    if (pendingMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    return [...serverMessagesWithPreviewHandoff, ...pendingMessages];
  }, [serverMessages, attachmentPreviewHandoffByMessageId, optimisticUserMessages]);
  const historicalWorkLogSummariesByTurnId = useMemo(
    () =>
      deriveHistoricalWorkLogSummaries({
        messages: timelineMessages,
        activities: threadActivities,
        latestTurnId: activeLatestTurn?.turnId ?? null,
      }),
    [activeLatestTurn?.turnId, threadActivities, timelineMessages],
  );
  const timelineEntries = useMemo(
    () =>
      deriveTimelineEntries(timelineMessages, activeThread?.proposedPlans ?? [], workLogEntries),
    [activeThread?.proposedPlans, timelineMessages, workLogEntries],
  );
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  const turnDiffSummaryByAssistantMessageId = useMemo(() => {
    const byMessageId = new Map<MessageId, TurnDiffSummary>();
    for (const summary of turnDiffSummaries) {
      if (!summary.assistantMessageId) continue;
      byMessageId.set(summary.assistantMessageId, summary);
    }
    return byMessageId;
  }, [turnDiffSummaries]);
  const revertTurnCountByUserMessageId = useMemo(() => {
    const byUserMessageId = new Map<MessageId, number>();
    for (let index = 0; index < timelineEntries.length; index += 1) {
      const entry = timelineEntries[index];
      if (!entry || entry.kind !== "message" || entry.message.role !== "user") {
        continue;
      }

      for (let nextIndex = index + 1; nextIndex < timelineEntries.length; nextIndex += 1) {
        const nextEntry = timelineEntries[nextIndex];
        if (!nextEntry || nextEntry.kind !== "message") {
          continue;
        }
        if (nextEntry.message.role === "user") {
          break;
        }
        const summary = turnDiffSummaryByAssistantMessageId.get(nextEntry.message.id);
        if (!summary) {
          continue;
        }
        const turnCount =
          summary.checkpointTurnCount ?? inferredCheckpointTurnCountByTurnId[summary.turnId];
        if (typeof turnCount !== "number") {
          break;
        }
        byUserMessageId.set(entry.message.id, Math.max(0, turnCount - 1));
        break;
      }
    }

    return byUserMessageId;
  }, [inferredCheckpointTurnCountByTurnId, timelineEntries, turnDiffSummaryByAssistantMessageId]);

  const completionSummary = useMemo(() => {
    if (!latestTurnSettled) return null;
    if (!activeLatestTurn?.startedAt) return null;
    if (!activeLatestTurn.completedAt) return null;
    if (!latestTurnHasToolActivity) return null;

    const elapsed = formatElapsed(activeLatestTurn.startedAt, activeLatestTurn.completedAt);
    return elapsed ? `Worked for ${elapsed}` : null;
  }, [
    activeLatestTurn?.completedAt,
    activeLatestTurn?.startedAt,
    latestTurnHasToolActivity,
    latestTurnSettled,
  ]);
  const completionDividerAfterEntryId = useMemo(() => {
    if (!latestTurnSettled) return null;
    if (!completionSummary) return null;
    return deriveCompletionDividerAfterEntryId(timelineEntries, activeLatestTurn);
  }, [activeLatestTurn, completionSummary, latestTurnSettled, timelineEntries]);
  const gitCwd = activeThread?.worktreePath ?? activeProject?.cwd ?? null;
  const gitStatusQuery = useGitStatus({ environmentId, cwd: gitCwd });
  const keybindings = useServerKeybindings();
  const availableEditors = useServerAvailableEditors();
  const terminal = useServerTerminal();
  // Prefer an instance-id match so a custom Codex instance (e.g.
  // `codex_personal`) surfaces its own status/message in the banner rather
  // than the default Codex's. Falls back to first-match-by-kind when no
  // saved instance id is available or the instance no longer exists.
  const activeProviderInstanceId =
    activeThread?.session?.providerInstanceId ??
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const activeProviderStatus = useMemo(() => {
    if (activeProviderInstanceId) {
      return (
        providerStatuses.find((status) => status.instanceId === activeProviderInstanceId) ?? null
      );
    }
    const defaultInstanceId = defaultInstanceIdForDriver(selectedProvider);
    return providerStatuses.find((status) => status.instanceId === defaultInstanceId) ?? null;
  }, [activeProviderInstanceId, providerStatuses, selectedProvider]);
  const activeProviderLiveSteerSupported =
    activeProviderStatus?.runtimeCapabilities?.liveSteer === "supported";
  const goalControlsSupported =
    isServerThread &&
    activeProviderStatus?.driver === "codex" &&
    activeProviderStatus.runtimeCapabilities?.threadGoals === "supported";
  const openThreadGoalDialog = useCallback(
    (input?: {
      readonly mode?: ThreadGoalDialogMode;
      readonly seedObjective?: string | null;
      readonly confirmReplacement?: boolean;
    }) => {
      if (!goalControlsSupported) return;
      setThreadGoalDialog((current) => ({
        open: true,
        revision: current.revision + 1,
        mode: input?.mode ?? ((activeThread?.goal ?? null) === null ? "edit" : "summary"),
        seedObjective: input?.seedObjective ?? null,
        confirmReplacement: input?.confirmReplacement ?? false,
      }));
    },
    [activeThread?.goal, goalControlsSupported],
  );
  const closeThreadGoalDialog = useCallback(() => {
    setThreadGoalDialog((current) =>
      current.open
        ? {
            ...current,
            open: false,
          }
        : current,
    );
  }, []);

  useEffect(() => {
    closeThreadGoalDialog();
  }, [closeThreadGoalDialog, routeThreadKey]);

  const setThreadGoal = useCallback(
    async (patch: ThreadGoalSetPatch) => {
      if (!activeThread || !goalControlsSupported) {
        throw new Error("The current provider does not support thread goals.");
      }
      const api = readEnvironmentApi(activeThread.environmentId);
      if (!api) {
        throw new Error("Cafe Code is not connected.");
      }
      await api.orchestration.dispatchCommand({
        type: "thread.goal.set",
        commandId: newCommandId(),
        threadId: activeThread.id,
        ...(patch.objective !== undefined ? { objective: patch.objective } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.tokenBudget !== undefined ? { tokenBudget: patch.tokenBudget } : {}),
        ...(patch.replaceExisting !== undefined ? { replaceExisting: patch.replaceExisting } : {}),
        expectedUpdatedAt: activeThread.goal?.updatedAt ?? null,
        createdAt: new Date().toISOString(),
      });
    },
    [activeThread, goalControlsSupported],
  );

  const clearThreadGoal = useCallback(async () => {
    if (!activeThread || !goalControlsSupported) {
      throw new Error("The current provider does not support thread goals.");
    }
    const api = readEnvironmentApi(activeThread.environmentId);
    if (!api) {
      throw new Error("Cafe Code is not connected.");
    }
    await api.orchestration.dispatchCommand({
      type: "thread.goal.clear",
      commandId: newCommandId(),
      threadId: activeThread.id,
      expectedUpdatedAt: activeThread.goal?.updatedAt ?? null,
      createdAt: new Date().toISOString(),
    });
  }, [activeThread, goalControlsSupported]);
  const activeProviderLiveSteerAvailable = isLiveSteerAvailableForThread({
    liveSteerSupported: activeProviderLiveSteerSupported,
    provider: activeThread?.session?.provider ?? null,
    activeTurnId: activeThread?.session?.activeTurnId ?? null,
    latestTurn: activeLatestTurn,
  });
  const resolveQueuedFollowUpThread = useCallback((item: FollowUpQueueItem): Thread | undefined => {
    return selectThreadByRef(
      useStore.getState(),
      scopeThreadRef(item.environmentId, item.threadId),
    );
  }, []);
  const isThreadEnvironmentUnavailable = useCallback((_thread: Thread): boolean => false, []);
  const activeFollowUpThreadKey =
    activeThread === undefined
      ? null
      : followUpThreadMapKey(activeThread.environmentId, activeThread.id);
  const activeFollowUpThreadKeyRef = useRef(activeFollowUpThreadKey);
  activeFollowUpThreadKeyRef.current = activeFollowUpThreadKey;
  const activeProjectedManualFollowUps =
    isServerThread && activeThread ? activeThread.manualFollowUps : EMPTY_MANUAL_FOLLOW_UPS;
  const activeVisibleProjectedManualFollowUps = useMemo(
    () => visibleQueuedManualFollowUps(activeProjectedManualFollowUps),
    [activeProjectedManualFollowUps],
  );
  const activeProjectedManualFollowUpIds = useMemo(
    () => new Set(activeProjectedManualFollowUps.map((item) => item.id)),
    [activeProjectedManualFollowUps],
  );
  const activeLocalFollowUps =
    activeFollowUpThreadKey !== null
      ? (followUpQueueByThreadId[activeFollowUpThreadKey] ?? EMPTY_FOLLOW_UP_QUEUE)
      : EMPTY_FOLLOW_UP_QUEUE;
  const activeFollowUpQueue = activeLocalFollowUps.filter(
    (item) => !activeProjectedManualFollowUpIds.has(item.id),
  );
  const activeOperatorDispatchInFlight = isSendBusy || sendInFlightRef.current;
  const retainedFollowUpThreadRefs = useMemo(() => {
    const targets = collectRetainedFollowUpThreadTargets({
      queueGroups: Object.values(followUpQueueByThreadId),
      pendingTurnStarts: Object.values(queuedFollowUpPendingDispatchByThreadId),
      pendingDirectDispatches:
        activeThread !== undefined && activeOperatorDispatchInFlight
          ? [scopeThreadRef(activeThread.environmentId, activeThread.id)]
          : [],
      pendingSteers: Object.values(pendingSteerDispatchByMessageId),
      pendingInterruptRecoveries: Object.values(pendingSteerInterruptRecoveryByThreadId),
      projectedManualFollowUps: allThreadShells
        .filter((shell) => shell.manualFollowUpCount > 0)
        .map((shell) => scopeThreadRef(shell.environmentId, shell.id)),
    });
    return targets.map((target) => scopeThreadRef(target.environmentId, target.threadId));
  }, [
    activeOperatorDispatchInFlight,
    activeThread,
    allThreadShells,
    followUpQueueByThreadId,
    pendingSteerDispatchByMessageId,
    pendingSteerInterruptRecoveryByThreadId,
    queuedFollowUpPendingDispatchByThreadId,
  ]);
  useLayoutEffect(() => {
    manualFollowUpPriorityStore.replace(manualFollowUpPriorityOwner, retainedFollowUpThreadRefs);
  }, [manualFollowUpPriorityOwner, retainedFollowUpThreadRefs]);
  useLayoutEffect(
    () => () => {
      manualFollowUpPriorityStore.release(manualFollowUpPriorityOwner);
    },
    [manualFollowUpPriorityOwner],
  );
  const totalFollowUpQueueLength = useMemo(() => {
    const projectedKeys = new Set(
      allThreads.flatMap((thread) =>
        thread.manualFollowUps.map((item) =>
          manualFollowUpMapKey(thread.environmentId, thread.id, item.id),
        ),
      ),
    );
    const localOnlyCount = Object.values(followUpQueueByThreadId).reduce(
      (total, items) =>
        total +
        items.filter(
          (item) =>
            !projectedKeys.has(manualFollowUpMapKey(item.environmentId, item.threadId, item.id)),
        ).length,
      0,
    );
    return (
      localOnlyCount +
      allThreadShells.reduce((total, shell) => total + shell.manualFollowUpCount, 0)
    );
  }, [allThreadShells, allThreads, followUpQueueByThreadId]);
  useEffect(() => {
    const queuedItemIds = new Set<string>(
      Object.values(followUpQueueByThreadId).flatMap((items) => items.map((item) => item.id)),
    );
    for (const claimedItemId of claimedQueuedSteerItemIdsRef.current) {
      if (!queuedItemIds.has(claimedItemId)) {
        claimedQueuedSteerItemIdsRef.current.delete(claimedItemId);
      }
    }
  }, [followUpQueueByThreadId]);
  useEffect(() => {
    if (retainedFollowUpThreadRefs.length === 0) {
      return;
    }
    const releases = retainedFollowUpThreadRefs.map((ref) =>
      retainThreadDetailSubscription(ref.environmentId, ref.threadId),
    );
    return () => {
      for (const release of releases) {
        release();
      }
    };
  }, [retainedFollowUpThreadRefs]);
  useEffect(() => {
    const pendingEntries = Object.entries(queuedFollowUpPendingDispatchByThreadId);
    if (pendingEntries.length === 0) {
      return;
    }

    let changed = false;
    const nextPending: Record<string, QueuedFollowUpPendingDispatch> = {};
    const state = useStore.getState();
    for (const [threadId, pending] of pendingEntries) {
      const thread = selectThreadByRef(
        state,
        scopeThreadRef(pending.environmentId, pending.threadId),
      );
      if (
        !thread ||
        hasQueuedFollowUpDispatchBeenObserved({
          messageId: pending.messageId,
          dispatchedAt: pending.dispatchedAt,
          thread,
        })
      ) {
        changed = true;
        continue;
      }
      nextPending[threadId] = pending;
    }

    if (!changed) {
      return;
    }
    queuedFollowUpPendingDispatchByThreadIdRef.current = nextPending;
    setQueuedFollowUpPendingDispatchByThreadId(nextPending);
  }, [allThreads, queuedFollowUpPendingDispatchByThreadId]);
  const activeQueueTurnId = activeThread?.session?.activeTurnId ?? null;
  const followUpQueuePhase = resolveFollowUpQueuePhase({
    phase,
    latestTurn: activeLatestTurn,
    activeTurnId: activeQueueTurnId,
    sessionUpdatedAt: activeThread?.session?.updatedAt ?? null,
  });
  const followUpQueueUiIdle = followUpQueuePhase !== "running";
  const followUpQueueVisibleWorking =
    followUpQueuePhase === "running" || isComposerConnecting || isRevertingCheckpoint;
  const firstActiveProjectedManualFollowUp = activeProjectedManualFollowUps[0] ?? null;
  const firstActiveFollowUpQueueItem =
    firstActiveProjectedManualFollowUp === null ? (activeFollowUpQueue[0] ?? null) : null;
  const activeVisibleFollowUpQueueLength =
    activeVisibleProjectedManualFollowUps.length + activeFollowUpQueue.length;
  const activePendingFollowUpQueueLength =
    activeProjectedManualFollowUps.length + activeFollowUpQueue.length;
  const firstActiveAutomaticSteerRetryBlocker =
    activeThread !== undefined && firstActiveFollowUpQueueItem !== null
      ? resolveAutomaticSteerRetryBlocker({
          item: firstActiveFollowUpQueueItem,
          thread: activeThread,
          phase: followUpQueuePhase,
        })
      : null;
  const followUpQueueDispatchInFlight = queueDispatchInFlightRef.current;
  const activeQueuedFollowUpPendingDispatch =
    activeFollowUpThreadKey !== null &&
    queuedFollowUpPendingDispatchByThreadId[activeFollowUpThreadKey] !== undefined;
  const followUpQueueCanStartTurn = canStartQueuedFollowUpTurn({
    queueLength: activeVisibleFollowUpQueueLength,
    firstItemBlocked:
      firstActiveProjectedManualFollowUp === null ||
      firstActiveProjectedManualFollowUp.status !== "queued" ||
      pendingManualFollowUpCancellationKeysRef.current.has(
        firstActiveProjectedManualFollowUp
          ? manualFollowUpMapKey(
              activeThread?.environmentId ?? environmentId,
              activeThread?.id ?? threadId,
              firstActiveProjectedManualFollowUp.id,
            )
          : "",
      ),
    isWorking: followUpQueueVisibleWorking,
    isConnecting: isComposerConnecting,
    isEnvironmentUnavailable: activeEnvironmentUnavailable,
    isDispatchInFlight: followUpQueueDispatchInFlight || activeQueuedFollowUpPendingDispatch,
  });
  const followUpQueueViewItems = useMemo<readonly FollowUpQueueViewItem[]>(
    () => [
      ...activeProjectedManualFollowUps.map((item) => {
        const itemKey =
          activeThread === undefined
            ? ""
            : manualFollowUpMapKey(activeThread.environmentId, activeThread.id, item.id);
        const localItem = activeLocalFollowUps.find((entry) => entry.id === item.id);
        const promptText =
          item.status === "reserving" ? (localItem?.promptText ?? "") : item.message.text;
        const images =
          item.status === "reserving" ? (localItem?.images ?? []) : item.message.attachments;
        const blockedReason = pendingManualFollowUpCancellationKeysRef.current.has(itemKey)
          ? "Cancelling this queued follow-up…"
          : item.status === "reserving"
            ? (localItem?.blockedReason ?? "Receiving this operator follow-up\u2026")
            : item.status === "handoff"
              ? "Provider delivery is unconfirmed."
              : manualFollowUpActivationInFlightKeysRef.current.has(itemKey)
                ? "Handing this follow-up to the provider…"
                : null;
        return {
          id: item.id,
          preview:
            promptText.length > 0
              ? previewQueuedFollowUpText(promptText)
              : "Receiving operator follow-up\u2026",
          promptText,
          images,
          queuedAt: item.enqueuedAt,
          expanded: expandedDurableManualFollowUpIds.has(item.id),
          canExpand: canExpandQueuedFollowUpText(promptText) || images.length > 0,
          blockedReason,
          providerHandoff: item.status === "handoff",
          automaticSteerRetry: null,
        };
      }),
      ...activeFollowUpQueue.map((item) => ({
        id: item.id,
        preview: previewQueuedFollowUpText(item.promptText),
        promptText: item.promptText,
        images: item.images,
        queuedAt: item.queuedAt,
        expanded: item.expanded,
        canExpand: canExpandQueuedFollowUpText(item.promptText) || item.images.length > 0,
        blockedReason:
          item.enqueueStatus === "rejected"
            ? item.blockedReason
            : item.enqueueStatus === "acknowledged"
              ? "Saved; waiting for the server projection…"
              : "Saving this follow-up…",
        automaticSteerRetry:
          item.automaticSteerRetry === undefined ? null : item.automaticSteerRetry,
      })),
    ],
    [
      activeFollowUpQueue,
      activeLocalFollowUps,
      activeProjectedManualFollowUps,
      activeThread,
      expandedDurableManualFollowUpIds,
      manualFollowUpUiRevision,
    ],
  );
  const steeringFollowUpViewItems = useMemo<readonly SteeringFollowUpViewItem[]>(
    () =>
      Object.values(pendingSteerDispatchByMessageId)
        .filter(
          (pending) =>
            activeThread !== undefined &&
            pending.environmentId === activeThread.environmentId &&
            pending.threadId === activeThread.id,
        )
        .toSorted((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt))
        .map((pending) => ({
          id: pending.messageId,
          preview: previewQueuedFollowUpText(pending.snapshot.promptText),
          promptText: pending.snapshot.promptText,
          dispatchedAt: pending.dispatchedAt,
        })),
    [activeThread, pendingSteerDispatchByMessageId],
  );
  const activeSteeringFollowUpInFlight = steeringFollowUpViewItems.length > 0;
  const hasEarlierManualFollowUpForActiveThread =
    activePendingFollowUpQueueLength > 0 ||
    activeQueuedFollowUpPendingDispatch ||
    activeSteeringFollowUpInFlight ||
    Boolean(
      activeFollowUpThreadKey && pendingSteerInterruptRecoveryByThreadId[activeFollowUpThreadKey],
    );
  const canSteerFollowUpQueue =
    !isServerThread &&
    followUpQueuePhase === "running" &&
    activeProviderLiveSteerAvailable &&
    firstActiveAutomaticSteerRetryBlocker === null &&
    !isComposerConnecting &&
    !activeEnvironmentUnavailable &&
    !followUpQueueDispatchInFlight &&
    !activeQueuedFollowUpPendingDispatch &&
    !activeSteeringFollowUpInFlight;
  const canActivateRunningFollowUpQueueAction = canActivateRunningQueuedFollowUp({
    phase: followUpQueuePhase,
    liveSteerAvailable: activeProviderLiveSteerAvailable,
    hasRetryBlocker: firstActiveAutomaticSteerRetryBlocker !== null,
    isConnecting: isComposerConnecting,
    isEnvironmentUnavailable: activeEnvironmentUnavailable,
    isDispatchInFlight: followUpQueueDispatchInFlight,
    isQueuedDispatchPending: activeQueuedFollowUpPendingDispatch,
    isSteerInFlight: activeSteeringFollowUpInFlight,
    headStatus: firstActiveProjectedManualFollowUp?.status ?? null,
  });
  const followUpQueueAction = decideQueuedFollowUpAction({
    phase: followUpQueuePhase,
    liveSteerAvailable: activeProviderLiveSteerAvailable,
    canDispatchNow:
      firstActiveProjectedManualFollowUp === null
        ? false
        : followUpQueuePhase === "running"
          ? canActivateRunningFollowUpQueueAction
          : followUpQueueCanStartTurn,
  });
  const followUpQueueActionLabel = queuedFollowUpActionLabel(followUpQueueAction);
  const followUpQueueActionTitle = queuedFollowUpActionTitle(followUpQueueAction);
  const followUpQueueActionEnabled = followUpQueueAction !== "wait";
  useEffect(() => {
    if (activeVisibleFollowUpQueueLength > 0 && followUpQueueUiIdle && sendInFlightRef.current) {
      setSendInFlight(false);
    }
  }, [activeVisibleFollowUpQueueLength, followUpQueueUiIdle, setSendInFlight]);
  useEffect(() => {
    if (!desktopDebugEnabled) {
      return;
    }
    const bridge = window.desktopBridge;
    if (!bridge?.publishDebugSnapshot) {
      return;
    }

    const nowMs = performance.now();
    const msSinceLastPublish = nowMs - lastDesktopDebugSnapshotPublishedAtMsRef.current;
    if (
      lastDesktopDebugSnapshotPublishedAtMsRef.current > 0 &&
      msSinceLastPublish < DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS
    ) {
      if (desktopDebugSnapshotThrottleTimeoutRef.current === null) {
        desktopDebugSnapshotThrottleTimeoutRef.current = window.setTimeout(
          () => {
            desktopDebugSnapshotThrottleTimeoutRef.current = null;
            setDesktopDebugRevision((revision) => revision + 1);
          },
          Math.max(0, DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS - msSinceLastPublish),
        );
      }
      return;
    }

    if (desktopDebugSnapshotThrottleTimeoutRef.current !== null) {
      window.clearTimeout(desktopDebugSnapshotThrottleTimeoutRef.current);
      desktopDebugSnapshotThrottleTimeoutRef.current = null;
    }
    lastDesktopDebugSnapshotPublishedAtMsRef.current = nowMs;

    const snapshotBuildStartedAt = performance.now();
    const capturedAtMs = Date.now();
    const capturedAt = new Date(capturedAtMs).toISOString();
    const localApi = readLocalApi();
    const composerDebugState = readComposerHandle(composerRef)?.readDebugState() ?? null;
    const firstItem = firstActiveFollowUpQueueItem;
    const activePendingSteerInterruptRecovery =
      activeFollowUpThreadKey !== null
        ? (pendingSteerInterruptRecoveryByThreadIdRef.current[activeFollowUpThreadKey] ?? null)
        : null;
    const activeManualStopBarrier =
      activeFollowUpThreadKey !== null
        ? (manualStopBarrierByThreadKeyRef.current[activeFollowUpThreadKey] ?? null)
        : null;
    const queueBlockers: string[] = [];
    if (activeFollowUpQueue.length === 0) {
      queueBlockers.push("queue-empty");
    }
    if (firstItem?.blockedReason) {
      queueBlockers.push("first-item-blocked");
    }
    if (firstActiveAutomaticSteerRetryBlocker !== null) {
      queueBlockers.push(firstActiveAutomaticSteerRetryBlocker);
    }
    if (activeSteeringFollowUpInFlight) {
      queueBlockers.push("steer-dispatch-in-flight");
    }
    if (activePendingSteerInterruptRecovery !== null) {
      queueBlockers.push("pending-steer-interrupt-recovery");
    }
    if (activeManualStopBarrier !== null) {
      queueBlockers.push("manual-stop-barrier");
    }
    if (followUpQueueVisibleWorking) {
      queueBlockers.push("thread-visible-working");
    }
    if (isProviderConnecting) {
      queueBlockers.push("provider-connecting");
    }
    if (isConnecting) {
      queueBlockers.push("environment-connecting");
    }
    if (activeEnvironmentUnavailable) {
      queueBlockers.push("environment-unavailable");
    }
    if (followUpQueueDispatchInFlight) {
      queueBlockers.push("queue-dispatch-in-flight");
    }
    if (activeQueuedFollowUpPendingDispatch) {
      queueBlockers.push("queued-turn-start-awaiting-thread-update");
    }

    const recentMessages = activeThread?.messages.slice(-DEBUG_RECENT_MESSAGE_LIMIT) ?? [];
    const recentActivities = activeThread?.activities.slice(-DEBUG_RECENT_ACTIVITY_LIMIT) ?? [];
    const runtimeActivities =
      activeThread?.activities.filter(
        (activity) => activity.kind === "runtime.warning" || activity.kind === "runtime.error",
      ) ?? [];
    const queueEntries = Object.entries(followUpQueueByThreadIdRef.current);
    const orphanQueueEntries = queueEntries.filter(
      ([queuedThreadId, items]) =>
        queuedThreadId !== activeFollowUpThreadKey &&
        !knownScopedThreadKeys.has(queuedThreadId) &&
        items.length > 0,
    );
    const staleCompletedActiveTurn =
      activeThread?.session?.status === "running" &&
      activeThread.session.activeTurnId != null &&
      activeLatestTurn?.turnId === activeThread.session.activeTurnId &&
      activeLatestTurn.state === "completed" &&
      activeLatestTurn.completedAt != null;
    const latestTurnId = activeLatestTurn?.turnId ?? null;
    const latestTurnCompletedAt = activeLatestTurn?.completedAt ?? null;
    const activitiesAfterLatestTurnCompleted =
      activeThread && latestTurnId !== null && latestTurnCompletedAt !== null
        ? activeThread.activities.filter(
            (activity) =>
              activity.turnId === latestTurnId && activity.createdAt > latestTurnCompletedAt,
          )
        : [];
    const latestActivityAfterLatestTurnCompleted =
      activitiesAfterLatestTurnCompleted.at(-1) ?? null;
    const queuedThreadKeys = new Set(
      queueEntries
        .filter(([, items]) => items.length > 0)
        .map(([queuedThreadId]) => queuedThreadId),
    );
    const lifecycleByThreadKey = new Map(
      allThreads.map(
        (thread) =>
          [
            followUpThreadMapKey(thread.environmentId, thread.id),
            summarizeDebugThreadLifecycle(thread, capturedAtMs),
          ] as const,
      ),
    );
    const activeLifecycleSummary = activeThread
      ? (lifecycleByThreadKey.get(
          followUpThreadMapKey(activeThread.environmentId, activeThread.id),
        ) ?? null)
      : null;
    const activeThreadPerformance =
      activeThread == null ? null : summarizeDebugThreadPerformance(activeThread, capturedAtMs);
    const activeWaitReasons = deriveDebugWaitReasons({
      lifecycle: activeLifecycleSummary,
      performance: activeThreadPerformance,
      activeQueueLength: activeFollowUpQueue.length,
      activeSteeringFollowUpCount: steeringFollowUpViewItems.length,
      followUpQueueVisibleWorking,
      followUpQueueDispatchInFlight,
      activeTurnInProgress: isWorking || !latestTurnSettled,
    });
    const activeProviderContinuation = activeLifecycleSummary?.providerContinuation ?? null;
    const lifecycleSummaries = Array.from(lifecycleByThreadKey.values());
    const lifecycleRedFlagCounts = countBy(
      lifecycleSummaries.flatMap((thread) => thread.redFlags),
      (redFlag) => redFlag,
    );
    const maxThreadMessageCount = allThreads.reduce(
      (max, thread) => Math.max(max, thread.messages.length),
      0,
    );
    const maxThreadActivityCount = allThreads.reduce(
      (max, thread) => Math.max(max, thread.activities.length),
      0,
    );
    const interestingLifecycleThreads = lifecycleSummaries
      .filter(
        (thread) =>
          (thread.environmentId === activeThread?.environmentId && thread.id === activeThreadId) ||
          queuedThreadKeys.has(followUpThreadMapKey(thread.environmentId, thread.id)) ||
          thread.redFlags.length > 0 ||
          thread.isSessionRunning ||
          thread.isLatestTurnRunning ||
          thread.hasUnsettledLatestTurn ||
          thread.streamingMessageCount > 0 ||
          thread.session?.status === "error",
      )
      .slice(0, DEBUG_INTERESTING_THREAD_LIMIT);
    const notablePerformanceThreads = allThreads
      .filter((thread) => {
        const threadKey = followUpThreadMapKey(thread.environmentId, thread.id);
        const lifecycle = lifecycleByThreadKey.get(threadKey);
        return (
          (thread.environmentId === activeThread?.environmentId && thread.id === activeThreadId) ||
          queuedThreadKeys.has(threadKey) ||
          thread.session?.status === "running" ||
          thread.session?.status === "error" ||
          thread.error !== null ||
          thread.latestTurn?.state === "running" ||
          (lifecycle?.redFlags.length ?? 0) > 0
        );
      })
      .slice(0, DEBUG_INTERESTING_THREAD_LIMIT)
      .map((thread) =>
        summarizeDebugNotableThread({
          thread,
          lifecycle:
            lifecycleByThreadKey.get(followUpThreadMapKey(thread.environmentId, thread.id)) ?? null,
          nowMs: capturedAtMs,
        }),
      );
    const lifecycleQueueRedFlags = [
      activeFollowUpQueue.length > 0 && followUpQueueUiIdle && !followUpQueueCanStartTurn
        ? "queue-has-items-but-cannot-start-while-idle"
        : null,
      activeLifecycleSummary?.phase === "running" && !isWorking
        ? "ui-idle-while-session-running"
        : null,
      activeLifecycleSummary !== null &&
      activeLifecycleSummary.streamingMessageCount > 0 &&
      followUpQueueUiIdle
        ? "queue-sees-idle-while-message-streaming"
        : null,
    ].filter((value): value is string => value !== null);
    const currentTimelineListState = legendListRef.current?.getState?.() ?? null;
    const timelineScrollDebug: TimelineScrollDebugSnapshot = {
      state: {
        isAtEnd: isAtEndRef.current,
        userScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
        autoFollowTail: timelineAutoFollowTail,
        showScrollToBottom,
        stickToEndRevision: stickTimelineToEndRevision,
      },
      currentListMetrics: summarizeTimelineScrollMetrics({
        state: currentTimelineListState,
        rowCount: timelineEntries.length,
        autoFollowTail: timelineAutoFollowTail,
        stickToEndRevision: stickTimelineToEndRevision,
        nowMs: capturedAtMs,
      }),
      latest: timelineScrollDebugEventsRef.current.at(-1) ?? null,
      recent: timelineScrollDebugEventsRef.current,
    };

    const snapshot: DesktopRendererDebugSnapshot = {
      debugSnapshotVersion: DEBUG_SNAPSHOT_VERSION,
      source: "ChatView",
      capturedAt,
      debugPublisher: {
        heartbeatIntervalMs: DEBUG_RENDERER_HEARTBEAT_INTERVAL_MS,
        minSnapshotIntervalMs: DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS,
        revision: desktopDebugRevision,
      },
      diagnostics: {
        location: {
          pathname: window.location.pathname,
          search: window.location.search,
          hash: window.location.hash,
        },
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        online: navigator.onLine,
        localApi: {
          available: localApi !== undefined,
          traceDiagnosticsAvailable: typeof localApi?.server.getTraceDiagnostics === "function",
          processDiagnosticsAvailable: typeof localApi?.server.getProcessDiagnostics === "function",
          resourceHistoryAvailable:
            typeof localApi?.server.getProcessResourceHistory === "function",
        },
      },
      timelineScroll: timelineScrollDebug,
      composer: composerDebugState,
      performance: {
        rendererSnapshotBuildDurationMs: null,
        capturedAtEpochMs: capturedAtMs,
        activeThread: activeThreadPerformance,
        notableThreads: notablePerformanceThreads,
        storePressure: {
          threadCount: allThreads.length,
          maxThreadMessageCount,
          maxThreadActivityCount,
          threadsAtMessageLimit: allThreads.filter(
            (thread) => thread.messages.length >= DEBUG_THREAD_DETAIL_MESSAGE_LIMIT,
          ).length,
          threadsAtActivityLimit: allThreads.filter(
            (thread) => thread.activities.length >= DEBUG_THREAD_DETAIL_ACTIVITY_LIMIT,
          ).length,
          lifecycleRedFlagCounts,
        },
      },
      store: {
        projectCount: allProjects.length,
        threadCount: allThreads.length,
        activeThreadCount: allThreads.filter((thread) => thread.archivedAt === null).length,
        archivedThreadCount: allThreads.filter((thread) => thread.archivedAt !== null).length,
        threadsWithSessions: allThreads.filter((thread) => thread.session !== null).length,
        runningThreadIds: allThreads
          .filter((thread) => thread.session?.status === "running")
          .map((thread) => thread.id),
        errorThreadIds: allThreads
          .filter((thread) => thread.session?.status === "error" || thread.error !== null)
          .map((thread) => thread.id),
        messageRoleCounts: activeThread
          ? countBy(activeThread.messages, (message) => message.role)
          : {},
        activityKindCounts: activeThread
          ? countBy(activeThread.activities, (activity) => activity.kind)
          : {},
      },
      route: {
        routeKind,
        environmentId,
        routeThreadId: threadId,
        activeThreadId,
        isServerThread,
        isLocalDraftThread,
      },
      project: activeProject
        ? {
            id: activeProject.id,
            name: activeProject.name,
            cwd: activeProject.cwd,
          }
        : null,
      thread: activeThread
        ? {
            id: activeThread.id,
            title: activeThread.title,
            projectId: activeThread.projectId,
            worktreePath: activeThread.worktreePath,
            modelSelection: activeThread.modelSelection,
            runtimeMode: activeThread.runtimeMode,
            interactionMode: activeThread.interactionMode,
            error: activeThread.error ?? null,
            messageCount: activeThread.messages.length,
            activityCount: activeThread.activities.length,
            session: activeThread.session,
            latestTurn: activeLatestTurn,
            latestTurnSettled,
            consistency: {
              staleCompletedActiveTurn,
              sessionActiveTurnMatchesLatestTurn:
                activeThread.session?.activeTurnId != null &&
                activeLatestTurn?.turnId === activeThread.session.activeTurnId,
              latestTurnCompletedButSessionRunning:
                activeLatestTurn?.completedAt != null && activeThread.session?.status === "running",
              messageAfterLatestTurnCompletedCount:
                activeLifecycleSummary?.messageAfterLatestTurnCompletedCount ?? 0,
              latestMessageAfterLatestTurnCompleted:
                activeLifecycleSummary?.latestMessageAfterLatestTurnCompleted ?? null,
              activityAfterLatestTurnCompletedCount: activitiesAfterLatestTurnCompleted.length,
              latestActivityAfterLatestTurnCompleted:
                latestActivityAfterLatestTurnCompleted !== null
                  ? summarizeDebugActivity(latestActivityAfterLatestTurnCompleted)
                  : null,
              providerContinuation: activeProviderContinuation,
            },
            recentMessages: recentMessages.map(summarizeDebugMessage),
            recentActivities: recentActivities.map(summarizeDebugActivity),
            recentRuntimeEvents: runtimeActivities
              .slice(-DEBUG_RECENT_RUNTIME_EVENT_LIMIT)
              .map(summarizeDebugActivity),
            turnDiffSummaries: activeThread.turnDiffSummaries
              .slice(-10)
              .map(summarizeDebugTurnDiff),
          }
        : null,
      lifecycle: {
        active: activeLifecycleSummary,
        waitReasons: activeWaitReasons,
        counts: {
          sessionsRunning: lifecycleSummaries.filter((thread) => thread.isSessionRunning).length,
          sessionsWithActiveTurn: lifecycleSummaries.filter(
            (thread) => thread.activeTurnId !== null,
          ).length,
          latestTurnsRunning: lifecycleSummaries.filter((thread) => thread.isLatestTurnRunning)
            .length,
          unsettledLatestTurns: lifecycleSummaries.filter((thread) => thread.hasUnsettledLatestTurn)
            .length,
          threadsWithStreamingMessages: lifecycleSummaries.filter(
            (thread) => thread.streamingMessageCount > 0,
          ).length,
          streamingMessages: lifecycleSummaries.reduce(
            (total, thread) => total + thread.streamingMessageCount,
            0,
          ),
          staleCompletedActiveTurns: lifecycleSummaries.filter(
            (thread) => thread.staleCompletedActiveTurn,
          ).length,
          latestCompletedButSessionRunning: lifecycleSummaries.filter(
            (thread) => thread.latestTurnCompletedButSessionRunning,
          ).length,
          latestRunningButSessionNotRunning: lifecycleSummaries.filter(
            (thread) => thread.latestTurnRunningButSessionNotRunning,
          ).length,
          providerContinuationAfterLatestTurnCompleted: lifecycleSummaries.filter(
            (thread) => (thread.providerContinuation?.afterLatestTurnCompletedCount ?? 0) > 0,
          ).length,
          providerContinuationAfterEarliestCompletionSignal: lifecycleSummaries.filter(
            (thread) => (thread.providerContinuation?.afterEarliestCompletionSignalCount ?? 0) > 0,
          ).length,
          tokenUsageAfterCompletionSignal: lifecycleSummaries.filter(
            (thread) =>
              (thread.providerContinuation?.tokenUsageAfterEarliestCompletionSignalCount ?? 0) > 0,
          ).length,
          redFlagThreads: lifecycleSummaries.filter((thread) => thread.redFlags.length > 0).length,
        },
        interestingThreadLimit: DEBUG_INTERESTING_THREAD_LIMIT,
        interestingThreads: interestingLifecycleThreads,
        queueCoupling: {
          activeThreadId,
          activeQueueTurnId,
          activeQueueLength: activeFollowUpQueue.length,
          activeSteeringFollowUpCount: steeringFollowUpViewItems.length,
          activeSteeringFollowUpInFlight,
          queueBlockers,
          firstActiveAutomaticSteerRetryBlocker,
          activePendingSteerInterruptRecovery:
            activePendingSteerInterruptRecovery === null
              ? null
              : {
                  threadId: activePendingSteerInterruptRecovery.threadId,
                  interruptedTurnId: activePendingSteerInterruptRecovery.interruptedTurnId,
                  pendingMessageCount: activePendingSteerInterruptRecovery.pendingMessageIds.length,
                  requestedAt: activePendingSteerInterruptRecovery.requestedAt,
                },
          activeManualStopBarrier,
          followUpQueuePhase,
          followUpQueueUiIdle,
          followUpQueueVisibleWorking,
          followUpQueueCanStartTurn,
          followUpQueueDispatchInFlight,
          canSteerFollowUpQueue,
          canActivateRunningFollowUpQueueAction,
          followUpQueueAction,
          followUpQueueActionLabel,
          followUpQueueActionEnabled,
          waitReasons: activeWaitReasons,
          activeProviderLiveSteerSupported,
          activeProviderLiveSteerAvailable,
          uiWorking: isWorking,
          activeTurnInProgress: isWorking || !latestTurnSettled,
          isComposerConnecting,
          isProviderConnecting,
          isConnecting,
          isRevertingCheckpoint,
          activeEnvironmentUnavailable,
          redFlags: lifecycleQueueRedFlags,
        },
        localDispatch: {
          isSendBusy,
          sendInFlightRef: sendInFlightRef.current,
          queueDispatchInFlightRef: queueDispatchInFlightRef.current,
          dispatchGateRevision,
          desktopDebugRevision,
          serverAcknowledgedLocalDispatch,
          localDispatchStartedAt,
          activePendingApprovalRequestId: activePendingApproval?.requestId ?? null,
          activePendingUserInputRequestId: activePendingUserInput?.requestId ?? null,
        },
      },
      provider: {
        selectedProvider,
        activeProviderInstanceId,
        activeProviderLiveSteerSupported,
        activeProviderLiveSteerAvailable,
        activeProviderStatus: activeProviderStatus
          ? {
              instanceId: activeProviderStatus.instanceId,
              driver: activeProviderStatus.driver,
              displayName: activeProviderStatus.displayName ?? null,
              enabled: activeProviderStatus.enabled,
              installed: activeProviderStatus.installed,
              status: activeProviderStatus.status,
              availability: activeProviderStatus.availability ?? "available",
              unavailableReason: activeProviderStatus.unavailableReason ?? null,
              message: activeProviderStatus.message ?? null,
              checkedAt: activeProviderStatus.checkedAt,
              runtimeCapabilities: activeProviderStatus.runtimeCapabilities ?? null,
            }
          : null,
      },
      queue: {
        activeThreadId,
        length: activeFollowUpQueue.length,
        steeringLength: steeringFollowUpViewItems.length,
        firstItemId: firstItem?.id ?? null,
        firstItemBlockedReason: firstItem?.blockedReason ?? null,
        canStartTurn: followUpQueueCanStartTurn,
        blockers: queueBlockers,
        orphanQueues: Object.fromEntries(
          orphanQueueEntries.map(([queuedThreadId, items]) => [
            queuedThreadId,
            {
              length: items.length,
              itemIds: items.map((item) => item.id),
              promptPreviews: items.map((item) =>
                previewQueuedFollowUpText(item.promptText).slice(0, 240),
              ),
            },
          ]),
        ),
        allQueues: Object.fromEntries(
          Object.entries(followUpQueueByThreadIdRef.current).map(([queuedThreadId, items]) => [
            queuedThreadId,
            {
              length: items.length,
              firstItemId: items[0]?.id ?? null,
              blockedReasons: items.map((item) => item.blockedReason),
              items: items.map((item, index) => ({
                index,
                id: item.id,
                environmentId: item.environmentId,
                threadId: item.threadId,
                queuedAt: item.queuedAt,
                blockedReason: item.blockedReason,
                serverHandoffTarget: item.serverHandoffTarget,
                promptLength: item.promptText.length,
                promptPreview: previewQueuedFollowUpText(item.promptText).slice(0, 240),
                imageCount: item.images.length,
                provider: item.provider,
                model: item.model,
                automaticSteerRetry: item.automaticSteerRetry ?? null,
              })),
            },
          ]),
        ),
        steering: {
          length: Object.keys(pendingSteerDispatchByMessageId).length,
          activeThreadLength: steeringFollowUpViewItems.length,
          interruptRecoveries: Object.fromEntries(
            Object.entries(pendingSteerInterruptRecoveryByThreadIdRef.current).map(
              ([recoveryThreadId, recovery]) => [
                recoveryThreadId,
                {
                  environmentId: recovery.environmentId,
                  threadId: recovery.threadId,
                  interruptedTurnId: recovery.interruptedTurnId,
                  pendingMessageIds: recovery.pendingMessageIds,
                  pendingMessageCount: recovery.pendingMessageIds.length,
                  requestedAt: recovery.requestedAt,
                },
              ],
            ),
          ),
          items: Object.values(pendingSteerDispatchByMessageId)
            .toSorted((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt))
            .map((pending) => ({
              environmentId: pending.environmentId,
              threadId: pending.threadId,
              messageId: pending.messageId,
              turnId: pending.turnId,
              dispatchedAt: pending.dispatchedAt,
              promptLength: pending.snapshot.promptText.length,
              promptPreview: previewQueuedFollowUpText(pending.snapshot.promptText).slice(0, 240),
              imageCount: pending.snapshot.images.length,
              provider: pending.snapshot.provider,
              model: pending.snapshot.model,
            })),
        },
        manualStopBarriers: manualStopBarrierByThreadKeyRef.current,
        dispatchDebug: followUpQueueDebugRef.current,
        items: activeFollowUpQueue.map((item, index) => ({
          index,
          id: item.id,
          environmentId: item.environmentId,
          threadId: item.threadId,
          queuedAt: item.queuedAt,
          blockedReason: item.blockedReason,
          expanded: item.expanded,
          promptLength: item.promptText.length,
          promptPreview: previewQueuedFollowUpText(item.promptText).slice(0, 240),
          imageCount: item.images.length,
          provider: item.provider,
          model: item.model,
          modelSelection: item.modelSelection,
          runtimeMode: item.runtimeMode,
          interactionMode: item.interactionMode,
          automaticSteerRetry: item.automaticSteerRetry ?? null,
        })),
      },
      gates: {
        phase,
        followUpQueuePhase,
        followUpQueueUiIdle,
        followUpQueueVisibleWorking,
        followUpQueueCanStartTurn,
        followUpQueueDispatchInFlight,
        canSteerFollowUpQueue,
        canActivateRunningFollowUpQueueAction,
        firstActiveAutomaticSteerRetryBlocker,
        followUpQueueAction,
        followUpQueueActionLabel,
        followUpQueueActionEnabled,
        waitReasons: activeWaitReasons,
        isWorking,
        isSendBusy,
        hasEnvironmentApi: readEnvironmentApi(environmentId) !== null,
        hasDispatchFollowUpTurnStart: dispatchFollowUpTurnStartRef.current !== null,
        sendInFlightRef: sendInFlightRef.current,
        queueDispatchInFlightRef: queueDispatchInFlightRef.current,
        queuedFollowUpPendingDispatchByThreadId,
        pendingSteerDispatchByMessageId,
        dispatchGateRevision,
        desktopDebugRevision,
        isComposerConnecting,
        isProviderConnecting,
        isConnecting,
        isRevertingCheckpoint,
        activeEnvironmentUnavailable,
        serverAcknowledgedLocalDispatch,
        localDispatchStartedAt,
        activeQueueTurnId,
        activePendingApprovalRequestId: activePendingApproval?.requestId ?? null,
        activePendingUserInputRequestId: activePendingUserInput?.requestId ?? null,
      },
    };

    (
      snapshot.performance as {
        rendererSnapshotBuildDurationMs: number;
      }
    ).rendererSnapshotBuildDurationMs = roundDebugMs(performance.now() - snapshotBuildStartedAt);

    void bridge.publishDebugSnapshot(snapshot).catch(() => undefined);
  }, [
    activeEnvironmentUnavailable,
    activeFollowUpQueue,
    activeFollowUpThreadKey,
    activeLatestTurn,
    activePendingApproval?.requestId,
    activePendingUserInput?.requestId,
    activeProject,
    activeProviderInstanceId,
    activeProviderLiveSteerAvailable,
    activeProviderLiveSteerSupported,
    activeProviderStatus,
    activeQueueTurnId,
    activeThread,
    activeThreadId,
    activeQueuedFollowUpPendingDispatch,
    activeSteeringFollowUpInFlight,
    allProjects,
    allThreads,
    canActivateRunningFollowUpQueueAction,
    canSteerFollowUpQueue,
    composerRef,
    desktopDebugEnabled,
    desktopDebugRevision,
    dispatchGateRevision,
    environmentId,
    firstActiveAutomaticSteerRetryBlocker,
    firstActiveFollowUpQueueItem,
    followUpQueueAction,
    followUpQueueActionEnabled,
    followUpQueueActionLabel,
    followUpQueueCanStartTurn,
    followUpQueueDispatchInFlight,
    followUpQueuePhase,
    followUpQueueUiIdle,
    followUpQueueVisibleWorking,
    isComposerConnecting,
    isConnecting,
    isProviderConnecting,
    isLocalDraftThread,
    isRevertingCheckpoint,
    isSendBusy,
    isServerThread,
    isWorking,
    knownScopedThreadKeys,
    latestTurnSettled,
    localDispatchStartedAt,
    phase,
    pendingSteerDispatchByMessageId,
    queuedFollowUpPendingDispatchByThreadId,
    routeKind,
    selectedProvider,
    serverAcknowledgedLocalDispatch,
    showScrollToBottom,
    steeringFollowUpViewItems,
    threadId,
    timelineAutoFollowTail,
    timelineEntries.length,
    stickTimelineToEndRevision,
  ]);
  const activeProjectCwd = activeProject?.cwd ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  // Default true while loading to avoid toolbar flicker.
  const isGitRepo = gitStatusQuery.data?.isRepo ?? true;
  const shortcutLabelOptions = useMemo(() => ({ context: {} }), []);
  const diffPanelShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "diff.toggle", shortcutLabelOptions),
    [keybindings, shortcutLabelOptions],
  );
  const onToggleDiff = useCallback(() => {
    if (!isServerThread) {
      return;
    }
    if (!diffOpen) {
      onDiffPanelOpen?.();
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId,
        threadId,
      },
      replace: true,
      search: (previous) => {
        const rest = stripDiffSearchParams(previous);
        return diffOpen ? { ...rest, diff: undefined } : { ...rest, diff: "1" };
      },
    });
  }, [diffOpen, environmentId, isServerThread, navigate, onDiffPanelOpen, threadId]);

  const envLocked = Boolean(
    activeThread &&
    (activeThread.messages.length > 0 ||
      (activeThread.session !== null && activeThread.session.status !== "closed")),
  );

  // Handle environment change for draft threads.  When the user picks a
  // different environment we update the draft context to point at the physical
  // project in that environment while keeping the same logical project.
  const onEnvironmentChange = useCallback(
    (nextEnvironmentId: EnvironmentId) => {
      if (envLocked || !draftId) return;
      const target = logicalProjectEnvironments.find(
        (env) => env.environmentId === nextEnvironmentId,
      );
      if (!target) return;
      setDraftThreadContext(draftId, {
        projectRef: scopeProjectRef(target.environmentId, target.projectId),
      });
    },
    [draftId, envLocked, logicalProjectEnvironments, setDraftThreadContext],
  );

  const setThreadError = useCallback(
    (targetThreadId: ThreadId | null, error: string | null) => {
      if (!targetThreadId) return;
      const nextError = sanitizeThreadErrorMessage(error);
      const isCurrentServerThread = shouldWriteThreadErrorToCurrentServerThread({
        serverThread,
        routeThreadRef,
        targetThreadId,
      });
      if (isCurrentServerThread) {
        setStoreThreadError(targetThreadId, nextError);
        return;
      }
      const localDraftErrorKey = draftId ?? targetThreadId;
      setLocalDraftErrorsByDraftId((existing) => {
        if ((existing[localDraftErrorKey] ?? null) === nextError) {
          return existing;
        }
        return {
          ...existing,
          [localDraftErrorKey]: nextError,
        };
      });
    },
    [draftId, routeThreadRef, serverThread, setStoreThreadError],
  );
  const focusComposer = useCallback(() => {
    readComposerHandle(composerRef)?.focusAtEnd();
  }, [composerRef]);
  const scheduleComposerFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  }, [focusComposer]);

  const handleRuntimeModeChange = useCallback(
    (mode: RuntimeMode) => {
      if (mode === runtimeMode) return;
      setComposerDraftRuntimeMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { runtimeMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      isLocalDraftThread,
      runtimeMode,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftRuntimeMode,
      setDraftThreadContext,
    ],
  );

  const handleInteractionModeChange = useCallback(
    (mode: ProviderInteractionMode) => {
      if (mode === interactionMode) return;
      setComposerDraftInteractionMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { interactionMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      interactionMode,
      isLocalDraftThread,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftInteractionMode,
      setDraftThreadContext,
    ],
  );
  const toggleInteractionMode = useCallback(() => {
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  }, [handleInteractionModeChange, interactionMode]);

  const setPlanSidebarOpenForCurrentThread = useCallback(
    (open: boolean) => {
      if (routeKind === "server") {
        setPersistedPlanSidebarOpen(routeThreadKey, open);
        return;
      }
      setDraftPlanSidebarOpenByThreadKey((previous) =>
        previous[routeThreadKey] === open
          ? previous
          : {
              ...previous,
              [routeThreadKey]: open,
            },
      );
    },
    [routeKind, routeThreadKey, setPersistedPlanSidebarOpen],
  );

  const togglePlanSidebar = useCallback(() => {
    setPlanSidebarOpenForCurrentThread(!planSidebarOpen);
  }, [planSidebarOpen, setPlanSidebarOpenForCurrentThread]);
  const closePlanSidebar = useCallback(() => {
    setPlanSidebarOpenForCurrentThread(false);
  }, [setPlanSidebarOpenForCurrentThread]);

  const persistThreadSettingsForNextTurn = useCallback(
    async (input: {
      thread: Thread;
      threadId: ThreadId;
      createdAt: string;
      modelSelection?: ModelSelection;
      runtimeMode: RuntimeMode;
      interactionMode: ProviderInteractionMode;
    }) => {
      const api = readEnvironmentApi(input.thread.environmentId);
      if (!api) {
        return;
      }

      if (
        input.modelSelection !== undefined &&
        (input.modelSelection.model !== input.thread.modelSelection.model ||
          input.modelSelection.instanceId !== input.thread.modelSelection.instanceId ||
          JSON.stringify(input.modelSelection.options ?? null) !==
            JSON.stringify(input.thread.modelSelection.options ?? null))
      ) {
        await api.orchestration.dispatchCommand({
          type: "thread.meta.update",
          commandId: newCommandId(),
          threadId: input.threadId,
          modelSelection: input.modelSelection,
        });
      }

      if (input.runtimeMode !== input.thread.runtimeMode) {
        await api.orchestration.dispatchCommand({
          type: "thread.runtime-mode.set",
          commandId: newCommandId(),
          threadId: input.threadId,
          runtimeMode: input.runtimeMode,
          createdAt: input.createdAt,
        });
      }

      if (input.interactionMode !== input.thread.interactionMode) {
        await api.orchestration.dispatchCommand({
          type: "thread.interaction-mode.set",
          commandId: newCommandId(),
          threadId: input.threadId,
          interactionMode: input.interactionMode,
          createdAt: input.createdAt,
        });
      }
    },
    [],
  );

  // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
  // thread switches.  LegendList fires scroll events with isAtEnd=false while
  // initialScrollAtEnd is settling; hiding is always immediate.
  const showScrollDebouncer = useRef(
    new Debouncer(() => setShowScrollToBottom(true), { wait: 150 }),
  );
  const clearTimelineUserScrollIntentSettle = useCallback(() => {
    timelineUserScrollIntentSettleUntilMsRef.current = 0;
    if (timelineUserScrollIntentSettleTimeoutRef.current !== null) {
      window.clearTimeout(timelineUserScrollIntentSettleTimeoutRef.current);
      timelineUserScrollIntentSettleTimeoutRef.current = null;
    }
  }, []);
  const hideScrollToBottom = useCallback(
    (reason = "hide-scroll-to-bottom") => {
      const isStateChanging =
        !isAtEndRef.current ||
        timelineUserScrollIntentSinceResetRef.current ||
        !timelineAutoFollowTail ||
        showScrollToBottom;
      if (isStateChanging || reason.startsWith("local-message-submit")) {
        recordChatViewTimelineScrollDebugEvent(reason, {
          previousIsAtEnd: isAtEndRef.current,
          previousUserScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
          previousAutoFollowTail: timelineAutoFollowTail,
          previousShowScrollToBottom: showScrollToBottom,
        });
      }
      isAtEndRef.current = true;
      timelineUserScrollIntentSinceResetRef.current = false;
      clearTimelineUserScrollIntentSettle();
      setTimelineAutoFollowTail(true);
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
    },
    [
      clearTimelineUserScrollIntentSettle,
      recordChatViewTimelineScrollDebugEvent,
      showScrollToBottom,
      timelineAutoFollowTail,
    ],
  );

  // Scroll helpers — LegendList handles auto-scroll via maintainScrollAtEnd.
  const scrollToEnd = useCallback(
    (animated = false) => {
      timelineForcedScrollGenerationRef.current += 1;
      recordChatViewTimelineScrollDebugEvent("scroll-to-end-requested", { animated });
      hideScrollToBottom("scroll-to-end-hide-pill");
      void legendListRef.current?.scrollToEnd?.({ animated });
    },
    [hideScrollToBottom, recordChatViewTimelineScrollDebugEvent],
  );
  const pinTimelineToEndForLocalMessage = useCallback(() => {
    // Sending a local user message is an explicit request to move to the new
    // conversation tail. Do not trust LegendList's last scroll measurement
    // here: composer resize, virtual row replacement, and pending work rows can
    // briefly report "not at end" even though the user's next action should be
    // anchored to the prompt they just submitted.
    shouldPinTimelineToEndForLocalMessage();
    const forcedScrollGeneration = timelineForcedScrollGenerationRef.current + 1;
    timelineForcedScrollGenerationRef.current = forcedScrollGeneration;
    recordChatViewTimelineScrollDebugEvent("local-message-submit-pin-start", {
      previousIsAtEnd: isAtEndRef.current,
      previousUserScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
      previousAutoFollowTail: timelineAutoFollowTail,
      previousShowScrollToBottom: showScrollToBottom,
      listAvailable: legendListRef.current !== null,
    });
    hideScrollToBottom("local-message-submit-hide-pill");
    setStickTimelineToEndRevision((revision) => revision + 1);
    void legendListRef.current?.scrollToEnd?.({ animated: false });
    window.requestAnimationFrame(() => {
      if (forcedScrollGeneration !== timelineForcedScrollGenerationRef.current) {
        return;
      }
      recordChatViewTimelineScrollDebugEvent("local-message-submit-pin-raf-1");
      void legendListRef.current?.scrollToEnd?.({ animated: false });
      window.requestAnimationFrame(() => {
        if (forcedScrollGeneration !== timelineForcedScrollGenerationRef.current) {
          return;
        }
        recordChatViewTimelineScrollDebugEvent("local-message-submit-pin-raf-2");
        void legendListRef.current?.scrollToEnd?.({ animated: false });
      });
    });
  }, [
    hideScrollToBottom,
    recordChatViewTimelineScrollDebugEvent,
    showScrollToBottom,
    timelineAutoFollowTail,
  ]);
  const onIsAtEndChange = useCallback(
    (isAtEnd: boolean) => {
      if (isAtEnd) {
        if (
          shouldPreserveTimelineScrollReviewIntent({
            lastKnownAtEnd: isAtEndRef.current,
            userScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
            userScrollIntentSettleUntilMs: timelineUserScrollIntentSettleUntilMsRef.current,
            nowMs: Date.now(),
          })
        ) {
          recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
            isAtEnd,
            action: "preserve-user-scroll-intent-during-settle",
            settleUntilMs: timelineUserScrollIntentSettleUntilMsRef.current,
          });
          showScrollDebouncer.current.cancel();
          setShowScrollToBottom(false);
          setTimelineAutoFollowTail(false);
          return;
        }
        if (
          !isAtEndRef.current ||
          timelineUserScrollIntentSinceResetRef.current ||
          !timelineAutoFollowTail ||
          showScrollToBottom
        ) {
          recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
            isAtEnd,
            action: "hide-pill",
          });
        }
        hideScrollToBottom("timeline-reported-at-end");
        return;
      }

      if (!timelineUserScrollIntentSinceResetRef.current) {
        recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
          isAtEnd,
          action: "ignore-without-user-scroll-intent",
        });
        showScrollDebouncer.current.cancel();
        setShowScrollToBottom(false);
        return;
      }

      if (isAtEndRef.current === false) return;
      clearTimelineUserScrollIntentSettle();
      recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
        isAtEnd,
        action: "show-pill-after-debounce",
      });
      isAtEndRef.current = false;
      showScrollDebouncer.current.maybeExecute();
    },
    [
      clearTimelineUserScrollIntentSettle,
      hideScrollToBottom,
      recordChatViewTimelineScrollDebugEvent,
      showScrollToBottom,
      timelineAutoFollowTail,
    ],
  );
  const onTimelineUserScrollIntent = useCallback(() => {
    timelineForcedScrollGenerationRef.current += 1;
    clearTimelineUserScrollIntentSettle();
    const settleUntilMs = Date.now() + TIMELINE_USER_SCROLL_INTENT_SETTLE_MS;
    timelineUserScrollIntentSettleUntilMsRef.current = settleUntilMs;
    recordChatViewTimelineScrollDebugEvent("timeline-user-scroll-intent", {
      previousAutoFollowTail: timelineAutoFollowTail,
      previousShowScrollToBottom: showScrollToBottom,
      settleUntilMs,
    });
    timelineUserScrollIntentSinceResetRef.current = true;
    setTimelineAutoFollowTail(false);

    // A wheel event can precede LegendList's updated measurement. Re-read once
    // the gesture has settled: a real upward move becomes detached, while a
    // no-op gesture at the physical tail safely resumes normal following.
    timelineUserScrollIntentSettleTimeoutRef.current = window.setTimeout(() => {
      timelineUserScrollIntentSettleTimeoutRef.current = null;
      timelineUserScrollIntentSettleUntilMsRef.current = 0;
      if (!timelineUserScrollIntentSinceResetRef.current || isAtEndRef.current === false) {
        return;
      }
      const state = legendListRef.current?.getState?.();
      if (state) {
        onIsAtEndChange(isTimelineScrolledToEnd(state));
      }
    }, TIMELINE_USER_SCROLL_INTENT_SETTLE_MS);
  }, [
    clearTimelineUserScrollIntentSettle,
    onIsAtEndChange,
    recordChatViewTimelineScrollDebugEvent,
    showScrollToBottom,
    timelineAutoFollowTail,
  ]);

  useEffect(
    () => () => {
      clearTimelineUserScrollIntentSettle();
    },
    [clearTimelineUserScrollIntentSettle],
  );

  useEffect(() => {
    recordTimelineScrollDebugEvent({
      source: "ChatView",
      reason: "active-thread-scroll-state-reset",
      activeThreadId: activeThread?.id ?? null,
      activeTurnId: null,
      details: {
        activeThreadId: activeThread?.id ?? null,
      },
    });
    setPullRequestDialogState(null);
    timelineForcedScrollGenerationRef.current += 1;
    isAtEndRef.current = true;
    timelineUserScrollIntentSinceResetRef.current = false;
    clearTimelineUserScrollIntentSettle();
    setTimelineAutoFollowTail(true);
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(false);
    if (planSidebarOpenOnNextThreadRef.current) {
      planSidebarOpenOnNextThreadRef.current = false;
      setPlanSidebarOpenForCurrentThread(true);
    }
  }, [
    activeThread?.id,
    clearTimelineUserScrollIntentSettle,
    recordTimelineScrollDebugEvent,
    setPlanSidebarOpenForCurrentThread,
  ]);

  // Auto-open the plan sidebar when plan/todo steps arrive for the current turn.
  // Don't auto-open for plans carried over from a previous turn (the user can open manually).
  useEffect(() => {
    if (!autoOpenPlanSidebar) return;
    if (!activePlan) return;
    if (!hasPlanSidebarContent) return;
    if (planSidebarOpen) return;
    // Once the user has explicitly opened or closed the sidebar for this
    // thread, that thread-local preference wins over later task updates.
    if (planSidebarOpenPreference !== undefined) return;
    const latestTurnId = activeLatestTurn?.turnId ?? null;
    if (latestTurnId && activePlan.turnId !== latestTurnId) return;
    setPlanSidebarOpenForCurrentThread(true);
  }, [
    activePlan,
    activeLatestTurn?.turnId,
    autoOpenPlanSidebar,
    hasPlanSidebarContent,
    planSidebarOpen,
    planSidebarOpenPreference,
    setPlanSidebarOpenForCurrentThread,
  ]);

  useEffect(() => {
    setIsRevertingCheckpoint(false);
  }, [activeThread?.id]);

  // Auto-focusing the composer when a thread opens pops the on-screen keyboard
  // on mobile, which is disruptive when the user is just browsing threads. Skip
  // auto-focus on mobile; the user can tap the composer to focus it (the mobile
  // composer stays collapsed until then). Desktop behavior is unchanged.
  useEffect(() => {
    if (!activeThread?.id) return;
    if (viewportMatchesMobile || hasOnScreenKeyboard) return;
    const frame = window.requestAnimationFrame(() => {
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [activeThread?.id, focusComposer, hasOnScreenKeyboard, viewportMatchesMobile]);

  useEffect(() => {
    if (!activeThread?.id) return;
    if (activeThread.messages.length === 0) {
      return;
    }
    const serverIds = new Set(activeThread.messages.map((message) => message.id));
    const removedMessages = optimisticUserMessages.filter((message) => serverIds.has(message.id));
    if (removedMessages.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => !serverIds.has(message.id)),
      );
    }, 0);
    for (const removedMessage of removedMessages) {
      const previewUrls = collectUserMessageBlobPreviewUrls(removedMessage);
      if (previewUrls.length > 0) {
        handoffAttachmentPreviews(removedMessage.id, previewUrls);
        continue;
      }
      revokeUserMessagePreviewUrls(removedMessage);
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeThread?.id, activeThread?.messages, handoffAttachmentPreviews, optimisticUserMessages]);

  useEffect(() => {
    setOptimisticUserMessages((existing) => {
      for (const message of existing) {
        revokeUserMessagePreviewUrls(message);
      }
      return [];
    });
    resetLocalDispatch();
    setExpandedImage(null);
  }, [draftId, environmentId, resetLocalDispatch, threadId]);

  const closeExpandedImage = useCallback(() => {
    setExpandedImage(null);
  }, []);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeThread.messages.length === 0 &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranch !== undefined
      ? pendingServerThreadBranch
      : (activeThread?.branch ?? null);
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
  });

  useEffect(() => {
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [activeThread?.id]);

  useEffect(() => {
    if (canOverrideServerThreadEnvMode) {
      return;
    }
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [canOverrideServerThreadEnvMode]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (!activeThreadId || useCommandPaletteStore.getState().open || event.defaultPrevented) {
        return;
      }
      const shortcutContext = {
        modelPickerOpen: readComposerHandle(composerRef)?.isModelPickerOpen() ?? false,
      };

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (!command) return;

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        onToggleDiff();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        readComposerHandle(composerRef)?.toggleModelPicker();
        return;
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [activeThreadId, composerRef, keybindings, onToggleDiff]);

  const onRevertToTurnCount = useCallback(
    async (turnCount: number) => {
      const api = readEnvironmentApi(environmentId);
      const localApi = readLocalApi();
      if (!api || !localApi || !activeThread || isRevertingCheckpoint) return;

      if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
        setThreadError(
          activeThread.id,
          `Reconnect ${activeEnvironmentUnavailableLabel} before reverting checkpoints.`,
        );
        return;
      }
      if (phase === "running" || isSendBusy || isComposerConnecting) {
        setThreadError(activeThread.id, "Interrupt the current turn before reverting checkpoints.");
        return;
      }
      const confirmed = await localApi.dialogs.confirm(
        [
          `Revert this thread to checkpoint ${turnCount}?`,
          "This will discard newer messages and turn diffs in this thread.",
          "This action cannot be undone.",
        ].join("\n"),
      );
      if (!confirmed) {
        return;
      }

      setIsRevertingCheckpoint(true);
      setThreadError(activeThread.id, null);
      try {
        await api.orchestration.dispatchCommand({
          type: "thread.checkpoint.revert",
          commandId: newCommandId(),
          threadId: activeThread.id,
          turnCount,
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        setThreadError(
          activeThread.id,
          err instanceof Error ? err.message : "Failed to revert thread state.",
        );
      }
      setIsRevertingCheckpoint(false);
    },
    [
      activeThread,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      environmentId,
      isComposerConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      phase,
      setThreadError,
    ],
  );

  const readComposerSnapshotForDispatch = (): ComposerSendSnapshot | null => {
    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx) return null;
    const browserDispatch = buildEphemeralBrowserDispatchPrompt(
      promptRef.current,
      sendCtx.ephemeralBrowserContext,
    );
    const researchPrompt = buildDeepResearchPrompt(
      browserDispatch.dispatchPrompt,
      sendCtx.deepResearch,
      sendCtx.images.length > 0,
    );
    if (researchPrompt === null) {
      setThreadError(
        activeThreadId,
        "The message is too long for deep research. Shorten it and try again.",
      );
      return null;
    }
    return {
      promptText: researchPrompt,
      draftPromptText: browserDispatch.persistedDraftPrompt,
      ephemeralBrowserContext: browserDispatch.ephemeralBrowserContext,
      deepResearch: sendCtx.deepResearch,
      images: [...sendCtx.images],
      provider: sendCtx.selectedProvider,
      model: sendCtx.selectedModel,
      providerModels: sendCtx.selectedProviderModels,
      promptEffort: sendCtx.selectedPromptEffort,
      modelSelection: sendCtx.selectedModelSelection,
      runtimeMode,
      interactionMode,
    };
  };

  const outgoingTextForSnapshot = (snapshot: ComposerSendSnapshot): string =>
    formatOutgoingPrompt({
      provider: snapshot.provider,
      model: snapshot.model,
      models: snapshot.providerModels,
      effort: snapshot.promptEffort,
      text: snapshot.promptText || IMAGE_ONLY_BOOTSTRAP_PROMPT,
    });

  const clearActiveComposerContent = (options?: {
    readonly refocus?: boolean;
    readonly revokeImagePreviews?: boolean;
  }) => {
    const previewUrlsToRevoke = options?.revokeImagePreviews
      ? composerImagesRef.current.map((image) => image.previewUrl)
      : [];
    promptRef.current = "";
    clearComposerDraftContent(composerDraftTarget);
    composerRef.current?.resetCursorState();
    composerRef.current?.clearEphemeralBrowserContext();
    composerRef.current?.setDeepResearch(false);
    for (const previewUrl of previewUrlsToRevoke) {
      revokeBlobPreviewUrl(previewUrl);
    }
    if (options?.refocus !== false) {
      scheduleComposerFocus();
    }
  };

  const restoreComposerSnapshotForRetry = (snapshot: ComposerSendSnapshot) => {
    const retryComposerImages = snapshot.images.map(cloneComposerImageForRetry);
    promptRef.current = snapshot.draftPromptText;
    composerImagesRef.current = retryComposerImages;
    setComposerDraftPrompt(composerDraftTarget, snapshot.draftPromptText);
    addComposerDraftImages(composerDraftTarget, retryComposerImages);
    composerRef.current?.resetCursorState({
      cursor: collapseExpandedComposerCursor(
        snapshot.draftPromptText,
        snapshot.draftPromptText.length,
      ),
      prompt: snapshot.draftPromptText,
      detectTrigger: true,
    });
    composerRef.current?.restoreEphemeralBrowserContext(snapshot.ephemeralBrowserContext);
    composerRef.current?.setDeepResearch(snapshot.deepResearch);
    scheduleComposerFocus();
  };

  const enqueueFollowUpSnapshot = (snapshot: ComposerSendSnapshot) => {
    if (!activeThread) return;
    const queuedAt = new Date().toISOString();
    const item: FollowUpQueueItem = {
      ...snapshot,
      // The composer draft remains intact until final enqueue receipt. Give
      // the queue independent preview URLs so cancelling or accepting the
      // queued copy cannot invalidate an attachment the operator is editing.
      images: snapshot.images.map(cloneComposerImageForRetry),
      id: newManualFollowUpId(),
      messageId: newMessageId(),
      reservationCommandId: newCommandId(),
      enqueueCommandId: newCommandId(),
      enqueueStatus: "pending",
      enqueueRetryAfterMs: 0,
      titleSeed: activeThread.title,
      environmentId: activeThread.environmentId,
      threadId: activeThread.id,
      serverHandoffTarget: isServerThread
        ? null
        : (draftThread?.promotedTo ?? scopeThreadRef(activeThread.environmentId, activeThread.id)),
      queuedAt,
      expanded: false,
      blockedReason: null,
    };
    const targetKey = followUpThreadMapKey(activeThread.environmentId, activeThread.id);
    setFollowUpQueueByThreadId((existing) => ({
      ...existing,
      [targetKey]: appendOperatorFollowUp(existing[targetKey] ?? EMPTY_FOLLOW_UP_QUEUE, item),
    }));
    setThreadError(activeThread.id, null);
    // Start the prompt-free reservation immediately. The composer remains
    // intact until the server acknowledges operator priority for this exact
    // thread, so a failed first RPC never destroys unsent work.
    if (isServerThread) {
      void dispatchFollowUpTurnStartRef.current?.(item);
    }
  };

  const removeFollowUpQueueItem = (
    targetEnvironmentId: EnvironmentId,
    targetThreadId: ThreadId,
    itemId: string,
    revoke: boolean,
  ) => {
    const targetKey = followUpThreadMapKey(targetEnvironmentId, targetThreadId);
    const removed = followUpQueueByThreadIdRef.current[targetKey]?.find(
      (item) => item.id === itemId,
    );
    if (removed && revoke) {
      revokeQueuedFollowUpPreviewUrls(removed);
    }
    setFollowUpQueueByThreadId((existing) => {
      const current = existing[targetKey] ?? EMPTY_FOLLOW_UP_QUEUE;
      const nextItems = current.filter((item) => item.id !== itemId);
      if (nextItems.length === current.length) return existing;
      const next = { ...existing };
      if (nextItems.length === 0) {
        delete next[targetKey];
      } else {
        next[targetKey] = nextItems;
      }
      return next;
    });
  };

  const setLocalManualFollowUpBlockedReason = (
    targetEnvironmentId: EnvironmentId,
    targetThreadId: ThreadId,
    followUpId: ManualFollowUpId,
    blockedReason: string | null,
  ): void => {
    const targetKey = followUpThreadMapKey(targetEnvironmentId, targetThreadId);
    setFollowUpQueueByThreadId((existing) => {
      const current = existing[targetKey] ?? EMPTY_FOLLOW_UP_QUEUE;
      let changed = false;
      const nextItems = current.map((entry) => {
        if (entry.id !== followUpId || entry.blockedReason === blockedReason) {
          return entry;
        }
        changed = true;
        return {
          ...entry,
          blockedReason,
        };
      });
      return changed
        ? {
            ...existing,
            [targetKey]: nextItems,
          }
        : existing;
    });
  };

  const dispatchManualFollowUpCancellation = async (
    targetEnvironmentId: EnvironmentId,
    targetThreadId: ThreadId,
    followUpId: ManualFollowUpId,
  ): Promise<boolean> => {
    const itemKey = manualFollowUpMapKey(targetEnvironmentId, targetThreadId, followUpId);
    if (
      manualFollowUpCancellationInFlightKeysRef.current.has(itemKey) ||
      manualFollowUpActivationInFlightKeysRef.current.has(itemKey) ||
      (manualFollowUpCancellationRetryAfterMsRef.current.get(itemKey) ?? 0) > Date.now()
    ) {
      return false;
    }
    const api = readEnvironmentApi(targetEnvironmentId);
    if (!api) {
      manualFollowUpCancellationRetryAfterMsRef.current.set(itemKey, Date.now() + 1_000);
      return false;
    }

    const cancellationCommand =
      manualFollowUpCancellationCommandsRef.current.get(itemKey) ??
      (() => {
        const created = {
          commandId: newCommandId(),
          createdAt: new Date().toISOString(),
        };
        manualFollowUpCancellationCommandsRef.current.set(itemKey, created);
        return created;
      })();
    manualFollowUpCancellationInFlightKeysRef.current.add(itemKey);
    pendingManualFollowUpCancellationKeysRef.current.add(itemKey);
    setLocalManualFollowUpBlockedReason(
      targetEnvironmentId,
      targetThreadId,
      followUpId,
      "Cancelling this queued follow-up…",
    );
    setManualFollowUpUiRevision((revision) => revision + 1);

    let accepted = false;
    let retryIndeterminate = false;
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.manual-follow-up.cancel",
        commandId: cancellationCommand.commandId,
        threadId: targetThreadId,
        followUpId,
        createdAt: cancellationCommand.createdAt,
      });
      accepted = true;
      manualFollowUpCancellationRequestedKeysRef.current.delete(itemKey);
      manualFollowUpCancellationCommandsRef.current.delete(itemKey);
      manualFollowUpCancellationRetryAfterMsRef.current.delete(itemKey);
      manualFollowUpDurablyReservedKeysRef.current.delete(itemKey);
      removeFollowUpQueueItem(targetEnvironmentId, targetThreadId, followUpId, true);
      setExpandedDurableManualFollowUpIds((existing) => {
        if (!existing.has(followUpId)) {
          return existing;
        }
        const next = new Set(existing);
        next.delete(followUpId);
        return next;
      });
      if (
        activeThread?.environmentId === targetEnvironmentId &&
        activeThread.id === targetThreadId
      ) {
        setThreadError(targetThreadId, null);
      }
      return true;
    } catch (error) {
      retryIndeterminate = isIndeterminateTransportError(error);
      manualFollowUpCancellationRetryAfterMsRef.current.set(
        itemKey,
        retryIndeterminate ? Date.now() + 1_000 : Number.POSITIVE_INFINITY,
      );
      if (!retryIndeterminate) {
        // A definitive rejection is a durable receipt for this command id.
        // A later operator retry must use a fresh id rather than replay it.
        manualFollowUpCancellationCommandsRef.current.delete(itemKey);
      }
      const cancellationError = describeSendFailureMessage(
        error,
        "Failed to remove queued follow-up.",
      );
      setLocalManualFollowUpBlockedReason(
        targetEnvironmentId,
        targetThreadId,
        followUpId,
        retryIndeterminate ? "Cancelling this queued follow-up…" : cancellationError,
      );
      if (
        activeThread?.environmentId === targetEnvironmentId &&
        activeThread.id === targetThreadId
      ) {
        setThreadError(targetThreadId, cancellationError);
      }
      return false;
    } finally {
      manualFollowUpCancellationInFlightKeysRef.current.delete(itemKey);
      if (accepted || !retryIndeterminate) {
        pendingManualFollowUpCancellationKeysRef.current.delete(itemKey);
      }
      setManualFollowUpUiRevision((revision) => revision + 1);
    }
  };
  dispatchManualFollowUpCancellationRef.current = dispatchManualFollowUpCancellation;

  const dispatchFollowUpTurnStart = async (item: FollowUpQueueItem) => {
    const queuedThread = resolveQueuedFollowUpThread(item);
    if (!queuedThread) {
      return;
    }
    const api = readEnvironmentApi(queuedThread.environmentId);
    if (!api) {
      return;
    }
    if (
      item.enqueueStatus === "reserving" ||
      item.enqueueStatus === "submitting" ||
      item.enqueueStatus === "acknowledged" ||
      item.enqueueStatus === "rejected" ||
      item.enqueueRetryAfterMs > Date.now() ||
      manualFollowUpEnqueueInFlightIdsRef.current.has(item.id)
    ) {
      return;
    }
    if (queueDispatchInFlightRef.current) {
      return;
    }

    const isVisibleThread =
      activeThread?.environmentId === queuedThread.environmentId &&
      activeThread.id === queuedThread.id;
    const threadKey = followUpThreadMapKey(item.environmentId, item.threadId);
    const itemKey = manualFollowUpMapKey(item.environmentId, item.threadId, item.id);
    let reservationAcknowledged = manualFollowUpDurablyReservedKeysRef.current.has(itemKey);
    manualFollowUpEnqueueInFlightIdsRef.current.add(item.id);
    setQueueDispatchInFlight(true);
    setFollowUpQueueByThreadId((existing) => {
      const targetKey = followUpThreadMapKey(item.environmentId, item.threadId);
      const current = existing[targetKey] ?? EMPTY_FOLLOW_UP_QUEUE;
      return {
        ...existing,
        [targetKey]: current.map((entry) =>
          entry.id === item.id
            ? {
                ...entry,
                enqueueStatus: "reserving",
                blockedReason: null,
              }
            : entry,
        ),
      };
    });

    try {
      await api.orchestration.dispatchCommand({
        type: "thread.manual-follow-up.reserve",
        commandId: item.reservationCommandId,
        threadId: item.threadId,
        followUpId: item.id,
        messageId: item.messageId,
        dispatch: {
          modelSelection: item.modelSelection,
          titleSeed: item.titleSeed,
          runtimeMode: item.runtimeMode,
          interactionMode: item.interactionMode,
        },
        createdAt: item.queuedAt,
      });
      reservationAcknowledged = true;
      manualFollowUpDurablyReservedKeysRef.current.add(itemKey);
      setFollowUpQueueByThreadId((existing) => {
        const targetKey = followUpThreadMapKey(item.environmentId, item.threadId);
        const current = existing[targetKey] ?? EMPTY_FOLLOW_UP_QUEUE;
        return {
          ...existing,
          [targetKey]: current.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  enqueueStatus: "reserved",
                  blockedReason: null,
                }
              : entry,
          ),
        };
      });
      if (manualFollowUpCancellationRequestedKeysRef.current.has(itemKey)) {
        await dispatchManualFollowUpCancellation(item.environmentId, item.threadId, item.id);
        return;
      }
      const attachments = await buildAttachmentsForSnapshot(item);
      if (manualFollowUpCancellationRequestedKeysRef.current.has(itemKey)) {
        await dispatchManualFollowUpCancellation(item.environmentId, item.threadId, item.id);
        return;
      }
      setFollowUpQueueByThreadId((existing) => {
        const targetKey = followUpThreadMapKey(item.environmentId, item.threadId);
        const current = existing[targetKey] ?? EMPTY_FOLLOW_UP_QUEUE;
        return {
          ...existing,
          [targetKey]: current.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  enqueueStatus: "submitting",
                }
              : entry,
          ),
        };
      });
      await api.orchestration.dispatchCommand({
        type: "thread.manual-follow-up.enqueue",
        commandId: item.enqueueCommandId,
        threadId: item.threadId,
        followUpId: item.id,
        reservationCommandId: item.reservationCommandId,
        message: {
          messageId: item.messageId,
          role: "user",
          text: outgoingTextForSnapshot(item),
          attachments,
        },
        dispatch: {
          modelSelection: item.modelSelection,
          titleSeed: item.titleSeed,
          runtimeMode: item.runtimeMode,
          interactionMode: item.interactionMode,
        },
        createdAt: item.queuedAt,
      });
      if (manualFollowUpCancellationRequestedKeysRef.current.has(itemKey)) {
        await dispatchManualFollowUpCancellation(item.environmentId, item.threadId, item.id);
        return;
      }
      if (
        activeFollowUpThreadKeyRef.current === threadKey &&
        promptRef.current === item.draftPromptText &&
        composerImagesRef.current.length === item.images.length &&
        composerImagesRef.current.every((image, index) => image.id === item.images[index]?.id)
      ) {
        clearActiveComposerContent({
          // On touch devices queueing comes from the send button while the
          // agent runs; do not reopen the keyboard the user just dismissed.
          refocus: !hasOnScreenKeyboard,
          revokeImagePreviews: true,
        });
      }
      // A resolved dispatch is a durable server receipt. Projection may arrive
      // before or after the RPC response; either one is sufficient to hand
      // ownership of the payload and attachment previews to the server.
      removeFollowUpQueueItem(item.environmentId, item.threadId, item.id, true);
      if (isVisibleThread) {
        setThreadError(item.threadId, null);
      }
    } catch (err) {
      const retryIndeterminate = isIndeterminateTransportError(err);
      if (manualFollowUpCancellationRequestedKeysRef.current.has(itemKey)) {
        if (reservationAcknowledged) {
          await dispatchManualFollowUpCancellation(item.environmentId, item.threadId, item.id);
        } else if (retryIndeterminate) {
          setFollowUpQueueByThreadId((existing) => {
            const current = existing[threadKey] ?? EMPTY_FOLLOW_UP_QUEUE;
            return {
              ...existing,
              [threadKey]: current.map((entry) =>
                entry.id === item.id
                  ? {
                      ...entry,
                      enqueueStatus: "pending",
                      enqueueRetryAfterMs: Date.now() + 1_000,
                      blockedReason: "Cancelling this queued follow-up…",
                    }
                  : entry,
              ),
            };
          });
        } else {
          // A definitive reserve rejection proves there is no durable item to
          // cancel. Keep the composer draft and discard only the local copy.
          manualFollowUpCancellationRequestedKeysRef.current.delete(itemKey);
          manualFollowUpCancellationCommandsRef.current.delete(itemKey);
          manualFollowUpCancellationRetryAfterMsRef.current.delete(itemKey);
          removeFollowUpQueueItem(item.environmentId, item.threadId, item.id, true);
        }
        return;
      }
      const queuedFollowUpError = describeSendFailureMessage(
        err,
        "Failed to save queued follow-up.",
      );
      setFollowUpQueueByThreadId((existing) => {
        const current = existing[threadKey] ?? EMPTY_FOLLOW_UP_QUEUE;
        return {
          ...existing,
          [threadKey]: current.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  enqueueStatus: retryIndeterminate ? "pending" : "rejected",
                  enqueueRetryAfterMs: retryIndeterminate ? Date.now() + 1_000 : 0,
                  blockedReason: queuedFollowUpError,
                }
              : entry,
          ),
        };
      });
      if (isVisibleThread) {
        setThreadError(item.threadId, queuedFollowUpError);
      }
    } finally {
      manualFollowUpEnqueueInFlightIdsRef.current.delete(item.id);
      setQueueDispatchInFlight(false);
    }
  };
  dispatchFollowUpTurnStartRef.current = dispatchFollowUpTurnStart;

  const dispatchProjectedManualFollowUp = async (
    targetThread: Thread,
    item: ThreadManualFollowUp,
    source: string,
    activationMode: ManualFollowUpActivationMode,
  ) => {
    const itemKey = manualFollowUpMapKey(targetThread.environmentId, targetThread.id, item.id);
    if (
      item.status !== "queued" ||
      manualFollowUpActivationInFlightKeysRef.current.has(itemKey) ||
      pendingManualFollowUpCancellationKeysRef.current.has(itemKey)
    ) {
      return;
    }
    const api = readEnvironmentApi(targetThread.environmentId);
    if (!api) {
      return;
    }

    manualFollowUpActivationInFlightKeysRef.current.add(itemKey);
    setManualFollowUpUiRevision((revision) => revision + 1);
    recordFollowUpQueueDebugAttempt(source, "durable-dispatch-started", {
      threadId: targetThread.id,
      itemId: item.id,
    });
    let accepted = false;
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.manual-follow-up.activate",
        commandId: newCommandId(),
        threadId: targetThread.id,
        followUpId: item.id,
        activationMode,
        createdAt: new Date().toISOString(),
      });
      accepted = true;
      if (
        activeThread?.environmentId === targetThread.environmentId &&
        activeThread.id === targetThread.id
      ) {
        setThreadError(targetThread.id, null);
      }
    } catch (error) {
      recordFollowUpQueueDebugAttempt(source, "durable-dispatch-failed", {
        threadId: targetThread.id,
        itemId: item.id,
      });
      if (
        activeThread?.environmentId === targetThread.environmentId &&
        activeThread.id === targetThread.id
      ) {
        setThreadError(
          targetThread.id,
          describeSendFailureMessage(error, "Failed to send queued follow-up."),
        );
      }
    } finally {
      if (!accepted) {
        manualFollowUpActivationInFlightKeysRef.current.delete(itemKey);
      }
      setManualFollowUpUiRevision((revision) => revision + 1);
    }
  };
  dispatchProjectedManualFollowUpRef.current = dispatchProjectedManualFollowUp;

  const cancelProjectedManualFollowUp = async (
    targetThread: Thread,
    item: ThreadManualFollowUp,
  ) => {
    const itemKey = manualFollowUpMapKey(targetThread.environmentId, targetThread.id, item.id);
    if (item.status === "handoff" || manualFollowUpActivationInFlightKeysRef.current.has(itemKey)) {
      return;
    }
    manualFollowUpCancellationRequestedKeysRef.current.add(itemKey);
    // An explicit click retries a prior definitive cancellation failure with a
    // fresh command id; indeterminate retries keep their exact command object.
    if (
      manualFollowUpCancellationRetryAfterMsRef.current.get(itemKey) === Number.POSITIVE_INFINITY
    ) {
      manualFollowUpCancellationRetryAfterMsRef.current.delete(itemKey);
    }
    setManualFollowUpUiRevision((revision) => revision + 1);
    await dispatchManualFollowUpCancellation(targetThread.environmentId, targetThread.id, item.id);
  };

  const dismissProjectedManualFollowUpHandoff = async (
    targetThread: Thread,
    item: ThreadManualFollowUp,
  ) => {
    const itemKey = manualFollowUpMapKey(targetThread.environmentId, targetThread.id, item.id);
    const api = readEnvironmentApi(targetThread.environmentId);
    const localApi = readLocalApi();
    if (item.status !== "handoff") return;
    const activationCommandId = item.activationCommandId;
    const inFlightKeys = manualFollowUpCancellationInFlightKeysRef.current;
    if (!api || !localApi || activationCommandId === null || inFlightKeys.has(itemKey)) {
      return;
    }
    inFlightKeys.add(itemKey);
    try {
      const confirmed = await localApi.dialogs.confirm(
        "Dismiss this follow-up from the queue? Check whether the provider received it first. The original message stays in chat, and later queued messages can continue.",
      );
      if (!confirmed) {
        return;
      }
      await api.orchestration.dispatchCommand({
        type: "thread.manual-follow-up.cancel",
        commandId: newCommandId(),
        threadId: targetThread.id,
        followUpId: item.id,
        dismissActivationCommandId: CommandId.make(activationCommandId),
        createdAt: new Date().toISOString(),
      });
      removeFollowUpQueueItem(targetThread.environmentId, targetThread.id, item.id, true);
      setThreadError(targetThread.id, null);
    } catch (error) {
      setThreadError(
        targetThread.id,
        describeSendFailureMessage(error, "Failed to dismiss the follow-up handoff."),
      );
    } finally {
      inFlightKeys.delete(itemKey);
    }
  };

  const dispatchSteerSnapshot = async (
    snapshot: ComposerSendSnapshot,
    options?: { queuedItem?: FollowUpQueueItem },
  ) => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread) return;
    if (!options?.queuedItem && sendInFlightRef.current) return;
    if (!activeProviderLiveSteerAvailable || phase !== "running") {
      if (!options?.queuedItem) {
        enqueueFollowUpSnapshot(snapshot);
      }
      return;
    }
    if (
      options?.queuedItem &&
      !tryClaimQueuedFollowUpDispatch(claimedQueuedSteerItemIdsRef.current, options.queuedItem.id)
    ) {
      recordFollowUpQueueDebugAttempt("queued-steer", "dispatch-already-claimed", {
        threadId: options.queuedItem.threadId,
        itemId: options.queuedItem.id,
      });
      return;
    }

    setSendInFlight(true);
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = outgoingTextForSnapshot(snapshot);
    const optimisticAttachments = optimisticAttachmentsForSnapshot(snapshot);
    const turnAttachmentsPromise = buildAttachmentsForSnapshot(snapshot);

    updatePendingSteerDispatches((current) => {
      const next = {
        ...current,
        [String(messageIdForSend)]: {
          environmentId: activeThread.environmentId,
          threadId: activeThread.id,
          messageId: messageIdForSend,
          turnId: activeThread.session?.activeTurnId ?? activeThread.latestTurn?.turnId ?? null,
          snapshot,
          dispatchedAt: messageCreatedAt,
        },
      };
      const pendingSteerEntries = Object.entries(next);
      if (pendingSteerEntries.length <= 64) {
        return next;
      }
      for (const [messageId] of pendingSteerEntries
        .toSorted(([, left], [, right]) => left.dispatchedAt.localeCompare(right.dispatchedAt))
        .slice(0, pendingSteerEntries.length - 64)) {
        delete next[messageId];
      }
      return next;
    });

    if (options?.queuedItem) {
      removeFollowUpQueueItem(
        options.queuedItem.environmentId,
        options.queuedItem.threadId,
        options.queuedItem.id,
        false,
      );
    }

    pinTimelineToEndForLocalMessage();
    setOptimisticUserMessages((existing) => [
      ...existing,
      {
        id: messageIdForSend,
        role: "user",
        text: outgoingMessageText,
        ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
        createdAt: messageCreatedAt,
        streaming: false,
      },
    ]);

    try {
      const turnAttachments = await turnAttachmentsPromise;
      await api.orchestration.dispatchCommand({
        type: "thread.turn.steer",
        commandId: newCommandId(),
        threadId: activeThread.id,
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          attachments: turnAttachments,
        },
        createdAt: messageCreatedAt,
      });
      setThreadError(activeThread.id, null);
      if (!options?.queuedItem) {
        clearActiveComposerContent();
      }
    } catch (err) {
      const queuedItemForRetry = options?.queuedItem
        ? {
            ...options.queuedItem,
            images: options.queuedItem.images.map(cloneComposerImageForRetry),
          }
        : null;
      removePendingSteerDispatch(messageIdForSend);
      setOptimisticUserMessages((existing) => {
        const removed = existing.filter((message) => message.id === messageIdForSend);
        for (const message of removed) {
          revokeUserMessagePreviewUrls(message);
        }
        return existing.filter((message) => message.id !== messageIdForSend);
      });
      if (queuedItemForRetry !== null) {
        releaseQueuedFollowUpDispatchClaim(
          claimedQueuedSteerItemIdsRef.current,
          queuedItemForRetry.id,
        );
        const queuedItemKey = followUpThreadMapKey(
          queuedItemForRetry.environmentId,
          queuedItemForRetry.threadId,
        );
        setFollowUpQueueByThreadId((existing) => ({
          ...existing,
          [queuedItemKey]: [
            queuedItemForRetry,
            ...(existing[queuedItemKey] ?? EMPTY_FOLLOW_UP_QUEUE),
          ],
        }));
      } else if (promptRef.current.length === 0 && composerImagesRef.current.length === 0) {
        restoreComposerSnapshotForRetry(snapshot);
      }
      setThreadError(activeThread.id, describeSendFailureMessage(err, "Failed to steer turn."));
    } finally {
      setSendInFlight(false);
    }
  };
  dispatchQueuedSteerRetryRef.current = (item) => dispatchSteerSnapshot(item, { queuedItem: item });

  useEffect(() => {
    if (!canSteerFollowUpQueue || !activeThread) {
      return;
    }

    const firstItem =
      followUpQueueByThreadIdRef.current[
        followUpThreadMapKey(activeThread.environmentId, activeThread.id)
      ]?.[0] ?? null;
    if (firstItem === null || !isAutomaticSteerRetryItem(firstItem)) {
      return;
    }

    const retryBlocker = resolveAutomaticSteerRetryBlocker({
      item: firstItem,
      thread: activeThread,
      phase: followUpQueuePhase,
    });
    if (retryBlocker !== null) {
      recordFollowUpQueueDebugAttempt("automatic-steer-retry", retryBlocker, {
        threadId: firstItem.threadId,
        itemId: firstItem.id,
      });
      return;
    }

    const dispatchQueuedSteerRetry = dispatchQueuedSteerRetryRef.current;
    if (dispatchQueuedSteerRetry === null) {
      recordFollowUpQueueDebugAttempt("automatic-steer-retry", "dispatch-ref-missing", {
        threadId: firstItem.threadId,
        itemId: firstItem.id,
      });
      return;
    }

    recordFollowUpQueueDebugAttempt("automatic-steer-retry", "dispatch-started", {
      threadId: firstItem.threadId,
      itemId: firstItem.id,
    });
    void dispatchQueuedSteerRetry(firstItem);
  }, [
    activeThread,
    canSteerFollowUpQueue,
    followUpQueueByThreadId,
    followUpQueuePhase,
    recordFollowUpQueueDebugAttempt,
  ]);

  const sendNativeResearch = async (): Promise<boolean> => {
    const composer = composerRef.current;
    const context = composer?.getSendContext();
    if (!composer || !context?.nativeResearch) return false;
    if (context.images.length || context.ephemeralBrowserContext) {
      setThreadError(
        activeThreadId,
        "API research accepts a text brief. Remove attachments and browser context, or choose research with the selected agent.",
      );
      return true;
    }
    const prompt = context.prompt;
    if (!prompt.trim()) return true;
    try {
      await composer.prepareNativeResearch(prompt);
      if (composerRef.current?.getSendContext().researchScopeKey === context.researchScopeKey) {
        composerRef.current.setDeepResearch(false);
        if (promptRef.current === prompt) clearActiveComposerContent({ refocus: false });
      }
    } catch (error) {
      setThreadError(
        activeThreadId,
        error instanceof Error ? error.message : "Could not prepare API research.",
      );
    }
    return true;
  };

  const onSend = async (e?: { preventDefault: () => void }) => {
    e?.preventDefault();
    // A real operator send invalidates any outstanding Auto Nudge
    // authorization before touching the provider.
    recordManualAutoNudgeActivity();
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread || activeEnvironmentUnavailable) return;
    if (activePendingProgress) {
      onAdvanceActivePendingUserInput();
      return;
    }
    if (await sendNativeResearch()) return;
    const snapshot = readComposerSnapshotForDispatch();
    if (!snapshot) return;
    const {
      images: composerImages,
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      providerModels: ctxSelectedProviderModels,
      promptEffort: ctxSelectedPromptEffort,
      modelSelection: ctxSelectedModelSelection,
    } = snapshot;
    const promptForSend = snapshot.promptText;
    const { trimmedPrompt: trimmed, hasSendableContent } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length,
    });
    if (
      hasSendableContent &&
      needsSupervisedChatMode(ctxSelectedProvider, runtimeMode, interactionMode)
    ) {
      setThreadError(activeThread.id, "Use Supervised chat to send a message to this provider.");
      return;
    }
    if (ctxSelectedProvider === GROK_API_DRIVER_KIND && composerImages.length > 0) {
      setThreadError(activeThread.id, "Remove attachments before sending to the paid xAI API.");
      return;
    }
    if (
      shouldQueueDuringProviderHandoff({
        isSendBusy,
        isConnecting: isComposerConnecting,
        isDispatchInFlight: sendInFlightRef.current,
      })
    ) {
      if (!hasSendableContent) return;
      // A provider handoff can take time, but it is not an input lock. Keep the
      // new operator message in the durable FIFO while the earlier send starts.
      updateManualStopBarrier(activeThread.environmentId, activeThread.id, null);
      pinTimelineToEndForLocalMessage();
      enqueueFollowUpSnapshot(snapshot);
      return;
    }
    const standaloneGoalCommand =
      composerImages.length === 0 && goalControlsSupported
        ? parseStandaloneComposerGoalCommand(trimmed)
        : null;
    if (standaloneGoalCommand !== null) {
      if (standaloneGoalCommand.action === "set" || standaloneGoalCommand.action === "resume") {
        updateManualStopBarrier(activeThread.environmentId, activeThread.id, null);
      }
      try {
        const goal = activeThread.goal ?? null;
        switch (standaloneGoalCommand.action) {
          case "show":
            openThreadGoalDialog();
            break;
          case "edit":
            openThreadGoalDialog({ mode: "edit" });
            break;
          case "set":
            if (goal === null) {
              await setThreadGoal({
                objective: standaloneGoalCommand.objective,
                status: "active",
                tokenBudget: null,
              });
            } else if (goal.status === "complete") {
              await setThreadGoal({
                objective: standaloneGoalCommand.objective,
                replaceExisting: true,
              });
            } else {
              openThreadGoalDialog({
                mode: "replace",
                seedObjective: standaloneGoalCommand.objective,
                confirmReplacement: true,
              });
            }
            break;
          case "pause":
            if (goal === null) {
              openThreadGoalDialog({ mode: "edit" });
            } else {
              await setThreadGoal({ status: "paused" });
            }
            break;
          case "resume":
            if (goal === null) {
              openThreadGoalDialog({ mode: "edit" });
            } else {
              await setThreadGoal({ status: "active" });
            }
            break;
          case "clear":
            if (goal !== null) {
              await clearThreadGoal();
            }
            break;
        }
      } catch (cause) {
        setThreadError(
          activeThread.id,
          cause instanceof Error ? cause.message : "The goal command could not be queued.",
        );
        return;
      }
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      scheduleComposerFocus();
      return;
    }
    // Sending new user intent explicitly releases a prior Stop barrier. The
    // queue watchdog itself never clears this state.
    updateManualStopBarrier(activeThread.environmentId, activeThread.id, null);
    const delivery = decideFollowUpDelivery({
      phase: followUpQueuePhase,
      requestedSteer: false,
      liveSteerSupported: activeProviderLiveSteerAvailable,
    });
    if (
      shouldQueueOperatorFollowUp({
        delivery,
        hasEarlierManualFollowUp: hasEarlierManualFollowUpForActiveThread,
      })
    ) {
      if (!hasSendableContent) return;
      pinTimelineToEndForLocalMessage();
      enqueueFollowUpSnapshot(snapshot);
      return;
    }
    if (showPlanFollowUpPrompt && activeProposedPlan) {
      const followUp = resolvePlanFollowUpSubmission({
        draftText: trimmed,
        planMarkdown: activeProposedPlan.planMarkdown,
      });
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      composerRef.current?.clearEphemeralBrowserContext();
      composerRef.current?.setDeepResearch(false);
      scheduleComposerFocus();
      await onSubmitPlanFollowUp({
        text: followUp.text,
        interactionMode: followUp.interactionMode,
      });
      return;
    }
    const standaloneSlashCommand =
      composerImages.length === 0 ? parseStandaloneComposerSlashCommand(trimmed) : null;
    if (standaloneSlashCommand) {
      handleInteractionModeChange(standaloneSlashCommand);
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      composerRef.current?.clearEphemeralBrowserContext();
      composerRef.current?.setDeepResearch(false);
      scheduleComposerFocus();
      return;
    }
    if (!hasSendableContent) return;
    const isFirstMessage = !isServerThread || activeThread.messages.length === 0;
    if (
      isServerThread &&
      !isFirstMessage &&
      activeAutoNudgeConfig !== null &&
      activeAutoNudgeConfig.mode !== "off"
    ) {
      // Established-thread operator sends enter through the prompt-free
      // reservation barrier even while the thread looks idle. This gives
      // manual intent authoritative FIFO priority before attachment encoding
      // or an Auto Nudge dispatch can consume the same completion.
      pinTimelineToEndForLocalMessage();
      enqueueFollowUpSnapshot(snapshot);
      return;
    }
    if (!activeProject) return;
    const threadIdForSend = activeThread.id;
    const baseBranchForWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath
        ? activeThreadBranch
        : null;

    // In worktree mode, require an explicit base branch so we don't silently
    // fall back to local execution when branch selection is missing.
    const shouldCreateWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath;
    if (shouldCreateWorktree && !activeThreadBranch) {
      setThreadError(threadIdForSend, "Select a base branch before sending in New worktree mode.");
      return;
    }

    setSendInFlight(true);
    beginLocalDispatch({ preparingWorktree: Boolean(baseBranchForWorktree) });

    const composerImagesSnapshot = [...composerImages];
    const messageTextForSend = promptForSend;
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: messageTextForSend || IMAGE_ONLY_BOOTSTRAP_PROMPT,
    });
    const turnAttachmentsPromise = Promise.all(
      composerImagesSnapshot.map(async (image) => ({
        type: "image" as const,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: await readFileAsDataUrl(image.file),
      })),
    );
    const optimisticAttachments = composerImagesSnapshot.map((image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      previewUrl: image.previewUrl,
    }));
    pinTimelineToEndForLocalMessage();

    setOptimisticUserMessages((existing) => [
      ...existing,
      {
        id: messageIdForSend,
        role: "user",
        text: outgoingMessageText,
        ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
        createdAt: messageCreatedAt,
        streaming: false,
      },
    ]);

    setThreadError(threadIdForSend, null);
    promptRef.current = "";
    clearComposerDraftContent(composerDraftTarget);
    composerRef.current?.resetCursorState();
    composerRef.current?.clearEphemeralBrowserContext();
    composerRef.current?.setDeepResearch(false);
    scheduleComposerFocus();

    let turnStartSucceeded = false;
    await (async () => {
      let firstComposerImageName: string | null = null;
      if (composerImagesSnapshot.length > 0) {
        const firstComposerImage = composerImagesSnapshot[0];
        if (firstComposerImage) {
          firstComposerImageName = firstComposerImage.name;
        }
      }
      let titleSeed = trimmed;
      if (!titleSeed) {
        if (firstComposerImageName) {
          titleSeed = `Image: ${firstComposerImageName}`;
        } else {
          titleSeed = "New thread";
        }
      }
      const title = truncate(titleSeed);
      const threadCreateModelSelection = createModelSelection(
        ctxSelectedModelSelection.instanceId,
        ctxSelectedModel || activeProject.defaultModelSelection?.model || DEFAULT_MODEL,
        ctxSelectedModelSelection.options,
      );

      // Auto-title from first message
      if (isFirstMessage && isServerThread) {
        await api.orchestration.dispatchCommand({
          type: "thread.meta.update",
          commandId: newCommandId(),
          threadId: threadIdForSend,
          title,
        });
      }

      if (isServerThread) {
        await persistThreadSettingsForNextTurn({
          thread: activeThread,
          threadId: threadIdForSend,
          createdAt: messageCreatedAt,
          ...(ctxSelectedModel ? { modelSelection: ctxSelectedModelSelection } : {}),
          runtimeMode,
          interactionMode,
        });
      }

      const turnAttachments = await turnAttachmentsPromise;
      const bootstrap =
        isLocalDraftThread || baseBranchForWorktree
          ? {
              ...(isLocalDraftThread
                ? {
                    createThread: {
                      projectId: activeProject.id,
                      title,
                      modelSelection: threadCreateModelSelection,
                      runtimeMode,
                      interactionMode,
                      branch: activeThreadBranch,
                      worktreePath: activeThread.worktreePath,
                      createdAt: activeThread.createdAt,
                    },
                  }
                : {}),
              ...(baseBranchForWorktree
                ? {
                    prepareWorktree: {
                      projectCwd: activeProject.cwd,
                      baseBranch: baseBranchForWorktree,
                      branch: buildTemporaryWorktreeBranchName(),
                    },
                    runSetupScript: true,
                  }
                : {}),
            }
          : undefined;
      beginLocalDispatch({ preparingWorktree: false });
      await api.orchestration.dispatchCommand({
        type: "thread.turn.start",
        commandId: newCommandId(),
        threadId: threadIdForSend,
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          attachments: turnAttachments,
        },
        modelSelection: ctxSelectedModelSelection,
        titleSeed: title,
        runtimeMode,
        interactionMode,
        ...(bootstrap ? { bootstrap } : {}),
        createdAt: messageCreatedAt,
      });
      turnStartSucceeded = true;
    })().catch(async (err: unknown) => {
      const recoverAsQueuedFollowUp =
        !turnStartSucceeded && isServerThread && isActiveTurnStartConflict(err);
      const removeFailedOptimisticMessage = () => {
        setOptimisticUserMessages((existing) => {
          const removed = existing.filter((message) => message.id === messageIdForSend);
          for (const message of removed) {
            revokeUserMessagePreviewUrls(message);
          }
          const next = existing.filter((message) => message.id !== messageIdForSend);
          return next.length === existing.length ? existing : next;
        });
      };
      if (recoverAsQueuedFollowUp) {
        removeFailedOptimisticMessage();
        // The server is authoritative about whether a turn is active. A
        // renderer can briefly retain an idle projection after reconnect or
        // while a fresh running snapshot is in flight. Preserve this exact
        // operator payload through the durable FIFO instead of restoring it
        // as a draft and asking the operator to retry. A newer draft already
        // in the composer remains untouched. The original turn.start
        // invariant remains strict for every other conflict.
        enqueueFollowUpSnapshot(snapshot);
        return;
      }
      if (
        !turnStartSucceeded &&
        promptRef.current.length === 0 &&
        composerImagesRef.current.length === 0
      ) {
        removeFailedOptimisticMessage();
        promptRef.current = snapshot.draftPromptText;
        const retryComposerImages = composerImagesSnapshot.map(cloneComposerImageForRetry);
        composerImagesRef.current = retryComposerImages;
        setComposerDraftPrompt(composerDraftTarget, snapshot.draftPromptText);
        addComposerDraftImages(composerDraftTarget, retryComposerImages);
        composerRef.current?.resetCursorState({
          cursor: collapseExpandedComposerCursor(
            snapshot.draftPromptText,
            snapshot.draftPromptText.length,
          ),
          prompt: snapshot.draftPromptText,
          detectTrigger: true,
        });
        composerRef.current?.restoreEphemeralBrowserContext(snapshot.ephemeralBrowserContext);
        composerRef.current?.setDeepResearch(snapshot.deepResearch);
        scheduleComposerFocus();
      }
      setThreadError(threadIdForSend, describeSendFailureMessage(err, "Failed to send message."));
    });
    setSendInFlight(false);
    if (!turnStartSucceeded) {
      resetLocalDispatch();
    }
  };

  const autoNudgeObservedCompletedTurnId =
    isServerThread &&
    activeThread &&
    activeLatestTurn?.state === "completed" &&
    activeLatestTurn.recovered !== true &&
    activeLatestTurn.completedAt
      ? activeLatestTurn.turnId
      : null;
  const autoNudgeObservedTerminalTurnKey =
    autoNudgeContextKey !== null && activeThread && autoNudgeObservedCompletedTurnId !== null
      ? buildAutoNudgeTerminalTurnKey({
          environmentId: activeThread.environmentId,
          threadId: activeThread.id,
          completedTurnId: autoNudgeObservedCompletedTurnId,
        })
      : null;
  const autoNudgeCompletedTurnId =
    autoNudgeObservedCompletedTurnId !== null &&
    latestTurnSettled &&
    activeThread?.session?.status === "ready"
      ? autoNudgeObservedCompletedTurnId
      : null;
  const autoNudgeConfigAccountsForCompletedTurn =
    autoNudgeCompletedTurnId !== null &&
    (activeAutoNudgeConfig?.baselineSettledTurnId === autoNudgeCompletedTurnId ||
      activeAutoNudgeConfig?.lastDispatchedSettledTurnId === autoNudgeCompletedTurnId ||
      // The turn our own dispatched message started is Auto Nudge's work, not
      // fresh operator-visible progress; without this a foreground nudge
      // re-armed itself off its own turn's completion. The server enforces the
      // same rule; checking here avoids even proposing the dispatch.
      (activeAutoNudgeConfig != null &&
        activeAutoNudgeConfig.lastDispatchedMessageId !== null &&
        (activeThread?.messages ?? []).some(
          (message) =>
            message.id === activeAutoNudgeConfig.lastDispatchedMessageId &&
            message.turnId === autoNudgeCompletedTurnId,
        )));
  const autoNudgeTerminalTurnKey =
    autoNudgeContextKey !== null &&
    autoNudgeCompletedTurnId !== null &&
    activeAutoNudgeConfig !== null &&
    activeAutoNudgeConfig.mode !== "off" &&
    activeAutoNudgeConfig.prompt.trim().length > 0 &&
    activeAutoNudgeConfig.roundsDispatched < activeAutoNudgeConfig.maxRounds &&
    !activeAutoNudgeConfig.backgroundContinuation &&
    !autoNudgeConfigAccountsForCompletedTurn
      ? autoNudgeObservedTerminalTurnKey
      : null;
  // Manual sends consume the shared terminal identity even while background
  // continuation owns dispatch or the final ready projection is still landing.
  autoNudgeTerminalTurnKeyRef.current = autoNudgeObservedTerminalTurnKey;
  const autoNudgeHasPendingWork =
    isWorking ||
    isComposerConnecting ||
    isSendBusy ||
    sendInFlightRef.current ||
    queueDispatchInFlightRef.current ||
    hasEarlierManualFollowUpForActiveThread ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0 ||
    respondingRequestIds.length > 0 ||
    respondingUserInputRequestIds.length > 0 ||
    Boolean(activeThread?.error) ||
    showPlanFollowUpPrompt;
  const autoNudgeProviderAvailable =
    activeProviderStatus?.status === "ready" &&
    activeProviderStatus.enabled &&
    activeProviderStatus.installed &&
    activeProviderStatus.availability !== "unavailable" &&
    activeProviderStatus.auth.status === "authenticated" &&
    providerAccountCanAcceptTurn(activeProviderStatus) &&
    !activeEnvironmentUnavailable;
  const autoNudgeEligibilityInput = {
    terminalTurnKey: autoNudgeTerminalTurnKey,
    // Server-configured background continuation owns its own dispatch lane.
    // The visible foreground must not race it for the same completed turn.
    mode:
      autoNudgeSuppressed || activeAutoNudgeConfig?.backgroundContinuation
        ? ("off" as const)
        : autoNudgeMode,
    hasManualActivity: promptRef.current.trim().length > 0 || composerImagesRef.current.length > 0,
    hasPendingWork: autoNudgeHasPendingWork,
    providerAvailable: autoNudgeProviderAvailable,
  };
  const autoNudgeEligible = canScheduleAutoNudge(autoNudgeEligibilityInput);
  const autoNudgeEligibilityRef = useRef(autoNudgeEligibilityInput);
  autoNudgeEligibilityRef.current = autoNudgeEligibilityInput;
  const autoNudgeForegroundDispatchAuthority: AutoNudgeForegroundDispatchAuthority | null =
    autoNudgeContextKey !== null &&
    autoNudgeTerminalTurnKey !== null &&
    autoNudgeCompletedTurnId !== null &&
    activeThread &&
    activeAutoNudgeConfig
      ? {
          contextKey: autoNudgeContextKey,
          terminalTurnKey: autoNudgeTerminalTurnKey,
          environmentId: activeThread.environmentId,
          threadId: activeThread.id,
          authorityRevision: activeAutoNudgeConfig.authorityRevision,
          completedTurnId: autoNudgeCompletedTurnId,
        }
      : null;
  const autoNudgeForegroundDispatchAuthorityRef =
    useRef<AutoNudgeForegroundDispatchAuthority | null>(null);
  autoNudgeForegroundDispatchAuthorityRef.current = autoNudgeForegroundDispatchAuthority;

  const previousAutoNudgeCompletionRef = useRef<{
    readonly contextKey: string;
    readonly terminalTurnKey: string | null;
  } | null>(null);
  const pendingAutoNudgeCompletionRef = useRef<{
    readonly contextKey: string;
    readonly terminalTurnKey: string;
  } | null>(null);

  useEffect(() => {
    const terminalTurnKey = autoNudgeTerminalTurnKey;
    if (autoNudgeContextKey === null) {
      previousAutoNudgeCompletionRef.current = null;
      pendingAutoNudgeCompletionRef.current = null;
      return;
    }
    const previousCompletion = previousAutoNudgeCompletionRef.current;
    previousAutoNudgeCompletionRef.current = {
      contextKey: autoNudgeContextKey,
      terminalTurnKey,
    };
    if (previousCompletion === null || previousCompletion.contextKey !== autoNudgeContextKey) {
      pendingAutoNudgeCompletionRef.current = null;
      return;
    }
    if (previousCompletion.terminalTurnKey !== terminalTurnKey) {
      pendingAutoNudgeCompletionRef.current =
        terminalTurnKey === null ? null : { contextKey: autoNudgeContextKey, terminalTurnKey };
    }
    const pendingCompletion = pendingAutoNudgeCompletionRef.current;
    if (
      pendingCompletion === null ||
      pendingCompletion.contextKey !== autoNudgeContextKey ||
      pendingCompletion.terminalTurnKey !== terminalTurnKey
    ) {
      return;
    }
    const alreadySent = terminalTurnKey !== null && autoNudgeLedgerRef.current.has(terminalTurnKey);
    if (terminalTurnKey === null || alreadySent) {
      pendingAutoNudgeCompletionRef.current = null;
      return;
    }
    if (autoNudgeEligibilityRef.current.hasManualActivity) {
      autoNudgeLedgerRef.current.mark(terminalTurnKey);
      pendingAutoNudgeCompletionRef.current = null;
      return;
    }
    if (!autoNudgeEligible) {
      return;
    }
    if (
      !canDispatchAutoNudge({
        terminalTurnKey,
        current: autoNudgeEligibilityRef.current,
        alreadyConsumed: autoNudgeLedgerRef.current.has(terminalTurnKey),
      })
    ) {
      return;
    }
    const authority = autoNudgeForegroundDispatchAuthorityRef.current;
    if (
      !authority ||
      authority.contextKey !== autoNudgeContextKeyRef.current ||
      authority.terminalTurnKey !== terminalTurnKey
    ) {
      return;
    }
    const api = readEnvironmentApi(authority.environmentId);
    if (!api) return;
    const command = {
      type: "thread.auto-nudge.dispatch" as const,
      commandId: newCommandId(),
      threadId: authority.threadId,
      expectedAuthorityRevision: authority.authorityRevision,
      completedTurnId: authority.completedTurnId,
      dispatchSource: "foreground" as const,
      messageId: newMessageId(),
      createdAt: new Date().toISOString(),
    };
    autoNudgeLedgerRef.current.mark(terminalTurnKey);
    pendingAutoNudgeCompletionRef.current = null;
    if (!getConfirmedAutoNudgeArming().confirmExecutionAuthorized()) return;
    void api.orchestration.dispatchCommand(command).catch(() => {
      if (autoNudgeContextKeyRef.current !== authority.contextKey) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Auto Nudge was not dispatched",
          description:
            "This thread's saved authority changed or the environment became unavailable.",
        }),
      );
    });
  }, [autoNudgeActivityRevision, autoNudgeContextKey, autoNudgeEligible, autoNudgeTerminalTurnKey]);

  const configureActiveThreadAutoNudge = async (
    values: AutoNudgeConfigureValues,
    kind: "mode" | "background" | "prompt" | "limits",
  ): Promise<void> => {
    const targetThread = isServerThread ? activeThread : null;
    const targetConfig = activeAutoNudgeConfig;
    const targetContextKey = autoNudgeContextKey;
    const api = targetThread ? readEnvironmentApi(targetThread.environmentId) : undefined;
    if (!targetThread || !targetConfig || !targetContextKey || !api) {
      if (autoNudgeContextKeyRef.current === targetContextKey) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to save Auto Nudge",
            description: "This thread's environment is not connected.",
          }),
        );
      }
      throw new Error("The thread environment is not connected.");
    }
    if (values.mode !== "off" && values.prompt.trim().length === 0) {
      throw new Error("An enabled Auto Nudge configuration requires a prompt.");
    }
    if (values.mode !== "off" && !getConfirmedAutoNudgeArming().confirmExecutionAuthorized()) {
      if (autoNudgeContextKeyRef.current === targetContextKey) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Emergency Stop all is active",
            description:
              "This thread was not enabled because the durable Emergency Stop barrier is active.",
          }),
        );
      }
      throw new Error("The durable Auto Nudge suppression barrier is active.");
    }
    if (autoNudgeWriteInFlightByScopeRef.current.has(targetContextKey)) {
      throw new Error("An Auto Nudge configuration write is already pending for this thread.");
    }

    const generation = autoNudgeWriteGenerationRef.current + 1;
    autoNudgeWriteGenerationRef.current = generation;
    const pendingWrite = { kind, generation } as const;
    autoNudgeWriteInFlightByScopeRef.current.set(targetContextKey, pendingWrite);
    setAutoNudgePendingWrites((pending) => ({
      ...pending,
      [targetContextKey]: pendingWrite,
    }));
    const commonCommand = {
      type: "thread.auto-nudge.configure" as const,
      commandId: newCommandId(),
      threadId: targetThread.id,
      expectedAuthorityRevision: targetConfig.authorityRevision,
      prompt: values.prompt,
      maxRounds: values.maxRounds,
      createdAt: new Date().toISOString(),
    };
    const command =
      values.mode === "off"
        ? {
            ...commonCommand,
            mode: "off" as const,
            backgroundContinuation: false as const,
          }
        : {
            ...commonCommand,
            mode: values.mode,
            backgroundContinuation: values.backgroundContinuation,
          };
    try {
      await api.orchestration.dispatchCommand(command);
    } catch (error) {
      if (
        autoNudgeContextKeyRef.current === targetContextKey &&
        autoNudgeWriteGenerationRef.current === generation
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to save Auto Nudge",
            description:
              "This thread changed or became unavailable. Its previous Auto Nudge settings remain in effect.",
          }),
        );
      }
      throw error;
    } finally {
      if (
        autoNudgeWriteInFlightByScopeRef.current.get(targetContextKey)?.generation === generation
      ) {
        autoNudgeWriteInFlightByScopeRef.current.delete(targetContextKey);
      }
      setAutoNudgePendingWrites((pending) => {
        if (pending[targetContextKey]?.generation !== generation) return pending;
        const { [targetContextKey]: _completed, ...remaining } = pending;
        return remaining;
      });
    }
  };

  const onAutoNudgeModeChange = (mode: AutoNudgeMode): void => {
    const config = activeAutoNudgeConfig;
    if (!config) return;
    if (mode === "off") {
      // Turning execution off is cost-sensitive. Use the unconditional
      // exact-thread Stop so a stale expected revision cannot leave it armed.
      onStopAutoNudgeThread();
      return;
    }
    cancelScheduledAutoNudge(false);
    if (autoNudgeSuppressed) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Emergency Stop all is active",
          description:
            "Allow Auto Nudge again only after every known thread has been confirmed Off.",
        }),
      );
      return;
    }
    const prompt = normalizeAutoNudgeBuiltInPrompt(
      mode,
      config.prompt,
      resolveUiLanguage(settings.uiLanguage),
    );
    void configureActiveThreadAutoNudge(
      {
        mode,
        prompt,
        backgroundContinuation: config.backgroundContinuation,
        maxRounds: config.maxRounds,
      },
      "mode",
    ).catch(() => undefined);
  };

  const onAutoNudgeBackgroundChange = (enabled: boolean): void => {
    const config = activeAutoNudgeConfig;
    if (!config || config.mode === "off") return;
    if (!enabled) {
      // There is no unconditional background-only revocation command. Stop
      // the exact thread rather than risk a stale configure leaving paid
      // background work active; foreground can be re-enabled explicitly.
      onStopAutoNudgeThread();
      return;
    }
    cancelScheduledAutoNudge(false);
    if (autoNudgeSuppressed) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Emergency Stop all is active",
          description:
            "Background continuation cannot be enabled until every known thread is confirmed Off.",
        }),
      );
      return;
    }
    void configureActiveThreadAutoNudge(
      {
        mode: config.mode,
        prompt: config.prompt,
        backgroundContinuation: true,
        maxRounds: config.maxRounds,
      },
      "background",
    ).catch(() => undefined);
  };

  const onSaveAutoNudgePrompt = (prompt: string): Promise<void> => {
    const config = activeAutoNudgeConfig;
    if (!config) return Promise.reject(new Error("No persisted thread is active."));
    // Emergency Stop all is an execution barrier. Prompt edits remain useful,
    // but saving one while suppressed must never recreate execution authority.
    const mode = autoNudgeSuppressed ? ("off" as const) : config.mode;
    return configureActiveThreadAutoNudge(
      {
        mode,
        prompt,
        backgroundContinuation: mode === "off" ? false : config.backgroundContinuation,
        maxRounds: config.maxRounds,
      },
      "prompt",
    );
  };

  const onSaveAutoNudgeLimits = (maxRounds: number): Promise<void> => {
    const config = activeAutoNudgeConfig;
    if (!config) return Promise.reject(new Error("No persisted thread is active."));
    // Limit edits are harmless while Emergency Stop all is latched, but they
    // must not recreate execution authority. Persist them with this exact
    // thread Off until the operator explicitly enables it again.
    const mode = autoNudgeSuppressed ? ("off" as const) : config.mode;
    return configureActiveThreadAutoNudge(
      {
        mode,
        prompt: config.prompt,
        backgroundContinuation: mode === "off" ? false : config.backgroundContinuation,
        maxRounds,
      },
      "limits",
    );
  };

  function onStopAutoNudgeThread(): void {
    const targetThread = isServerThread ? activeThread : null;
    const targetContextKey = autoNudgeContextKey;
    const api = targetThread ? readEnvironmentApi(targetThread.environmentId) : undefined;
    cancelScheduledAutoNudge(true);
    autoNudgeWriteGenerationRef.current += 1;
    setAutoNudgePendingWrites((pending) => {
      if (!targetContextKey || pending[targetContextKey] === undefined) return pending;
      const { [targetContextKey]: _stopped, ...remaining } = pending;
      return remaining;
    });
    if (!targetThread || !targetContextKey || !api) {
      if (autoNudgeContextKeyRef.current === targetContextKey) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not stop this thread",
            description:
              "Its environment is disconnected. Emergency Stop all remains available as a device-wide fail-closed barrier.",
          }),
        );
      }
      return;
    }
    const command = {
      type: "thread.auto-nudge.stop" as const,
      commandId: newCommandId(),
      threadId: targetThread.id,
      createdAt: new Date().toISOString(),
    };
    void api.orchestration.dispatchCommand(command).catch(() => {
      if (autoNudgeContextKeyRef.current !== targetContextKey) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not stop this thread",
          description:
            "The exact-thread Stop was not acknowledged. Retry when this environment is connected, or use Emergency Stop all.",
        }),
      );
    });
  }

  const onEmergencyStopAllAutoNudge = (): void => {
    cancelScheduledAutoNudge(true);
    autoNudgeWriteGenerationRef.current += 1;
    setAutoNudgePendingWrites({});
    // The coordinator observes this durable, cross-renderer barrier and
    // revokes every enabled server configuration. No project setting is used.
    getConfirmedAutoNudgeArming().suppress();
  };

  const onAllowAutoNudgeAgain = (): void => {
    const readClearBlocker = (): AutoNudgeClearBlocker | null => {
      if (!hasSavedEnvironmentRegistryHydrated()) return "environment-unavailable";
      // A configure RPC issued before Emergency Stop may not have reached the
      // server yet. Even if every current shell says Off, clearing the latch
      // before that RPC settles could expose authority that arrives later.
      if (autoNudgeWriteInFlightByScopeRef.current.size > 0) return "configuration-pending";
      const state = useStore.getState();
      const shells = selectThreadShellsAcrossEnvironments(state);
      const knownEnvironmentIds = new Set<EnvironmentId>();
      const primaryEnvironment = readPrimaryEnvironmentDescriptor();
      if (primaryEnvironment) knownEnvironmentIds.add(primaryEnvironment.environmentId);
      for (const environment of listSavedEnvironmentRecords()) {
        knownEnvironmentIds.add(environment.environmentId);
      }
      for (const shell of shells) {
        knownEnvironmentIds.add(shell.environmentId);
      }
      for (const environmentId of knownEnvironmentIds) {
        if (
          !readEnvironmentApi(environmentId) ||
          !selectEnvironmentState(state, environmentId).bootstrapComplete
        ) {
          return "environment-unavailable";
        }
      }
      return shells.some((shell) => shell.autoNudge.mode !== "off") ? "thread-enabled" : null;
    };
    const blockerAtClick = readClearBlocker();
    if (blockerAtClick) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Still stopping Auto Nudge threads",
          description: autoNudgeClearBlockerDescription(blockerAtClick),
        }),
      );
      return;
    }

    const stillStoppingError = new Error("Known Auto Nudge threads are not confirmed Off.");
    let blockerBeforeClear: AutoNudgeClearBlocker | null = null;
    void getConfirmedAutoNudgeArming()
      .arm({
        persistEnabled: async () => {
          // Re-read connectivity, hydration, and every shell immediately
          // before the arming helper clears its durable latch. An offline
          // environment may still hold enabled authority that this renderer
          // cannot see, and revocations can arrive after the click.
          blockerBeforeClear = readClearBlocker();
          if (blockerBeforeClear) throw stillStoppingError;
        },
        start: () => undefined,
        clearSuppression: true,
      })
      .then((cleared) => {
        if (cleared) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Auto Nudge remains stopped",
            description:
              "The durable Emergency Stop barrier could not be cleared safely. Retry after checking this device's storage and thread connections.",
          }),
        );
      })
      .catch((error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              error === stillStoppingError
                ? "Still stopping Auto Nudge threads"
                : "Auto Nudge remains stopped",
            description:
              error === stillStoppingError && blockerBeforeClear
                ? autoNudgeClearBlockerDescription(blockerBeforeClear)
                : "The durable Emergency Stop barrier could not be cleared safely.",
          }),
        );
      });
  };

  const onSteer = async (e?: { preventDefault: () => void }) => {
    e?.preventDefault();
    recordManualAutoNudgeActivity();
    if (!activeThread || activeEnvironmentUnavailable) {
      return;
    }
    if (activePendingProgress) {
      onAdvanceActivePendingUserInput();
      return;
    }
    if (await sendNativeResearch()) return;
    const snapshot = readComposerSnapshotForDispatch();
    if (!snapshot) return;
    const { hasSendableContent } = deriveComposerSendState({
      prompt: snapshot.promptText,
      imageCount: snapshot.images.length,
    });
    if (!hasSendableContent) return;
    if (
      shouldQueueDuringProviderHandoff({
        isSendBusy,
        isConnecting: isComposerConnecting,
        isDispatchInFlight: sendInFlightRef.current,
      })
    ) {
      updateManualStopBarrier(activeThread.environmentId, activeThread.id, null);
      pinTimelineToEndForLocalMessage();
      enqueueFollowUpSnapshot(snapshot);
      return;
    }
    updateManualStopBarrier(activeThread.environmentId, activeThread.id, null);
    const delivery = decideFollowUpDelivery({
      phase: followUpQueuePhase,
      requestedSteer: true,
      liveSteerSupported: activeProviderLiveSteerAvailable,
    });
    if (
      shouldQueueOperatorFollowUp({
        delivery,
        hasEarlierManualFollowUp: hasEarlierManualFollowUpForActiveThread,
      })
    ) {
      pinTimelineToEndForLocalMessage();
      enqueueFollowUpSnapshot(snapshot);
      return;
    }
    if (delivery === "send") {
      await onSend(e);
      return;
    }
    await dispatchSteerSnapshot(snapshot);
  };

  const onToggleFollowUpQueueItem = (itemId: string) => {
    if (!activeFollowUpThreadKey) return;
    const projectedItem = activeProjectedManualFollowUps.find((item) => item.id === itemId);
    if (projectedItem) {
      const localItem = activeLocalFollowUps.find((item) => item.id === itemId);
      const projectedText =
        projectedItem.status === "reserving"
          ? (localItem?.promptText ?? "")
          : projectedItem.message.text;
      const projectedAttachmentCount =
        projectedItem.status === "reserving"
          ? (localItem?.images.length ?? 0)
          : projectedItem.message.attachments.length;
      const canExpand = canExpandQueuedFollowUpText(projectedText) || projectedAttachmentCount > 0;
      setExpandedDurableManualFollowUpIds((existing) => {
        if (!canExpand) {
          if (!existing.has(projectedItem.id)) {
            return existing;
          }
          const next = new Set(existing);
          next.delete(projectedItem.id);
          return next;
        }
        const next = new Set(existing);
        if (next.has(projectedItem.id)) {
          next.delete(projectedItem.id);
        } else {
          next.add(projectedItem.id);
        }
        return next;
      });
      return;
    }
    setFollowUpQueueByThreadId((existing) => {
      const current = existing[activeFollowUpThreadKey] ?? EMPTY_FOLLOW_UP_QUEUE;
      if (current.length === 0) return existing;
      let changed = false;
      const nextItems: FollowUpQueueItem[] = [];
      for (const item of current) {
        if (item.id !== itemId) {
          nextItems.push(item);
          continue;
        }
        if (!canExpandQueuedFollowUpText(item.promptText) && item.images.length === 0) {
          changed = changed || item.expanded;
          nextItems.push({ ...item, expanded: false });
          continue;
        }
        changed = true;
        nextItems.push({
          ...item,
          expanded: !item.expanded,
        });
      }
      if (!changed) return existing;
      return {
        ...existing,
        [activeFollowUpThreadKey]: nextItems,
      };
    });
  };

  const armPendingSteerInterruptRecovery = (thread: Thread): void => {
    if (thread.session?.provider !== "codex") {
      return;
    }
    const pendingSteers = pendingSteerDispatchesForThread(
      pendingSteerDispatchByMessageIdRef.current,
      thread.environmentId,
      thread.id,
    );
    if (pendingSteers.length === 0) {
      return;
    }

    const requestedAt = new Date().toISOString();
    const recovery: PendingSteerInterruptRecovery = {
      environmentId: thread.environmentId,
      threadId: thread.id,
      interruptedTurnId: thread.session?.activeTurnId ?? thread.latestTurn?.turnId ?? null,
      pendingMessageIds: pendingSteers.map((pending) => pending.messageId),
      requestedAt,
    };
    updatePendingSteerInterruptRecoveries((current) => ({
      ...current,
      [followUpThreadMapKey(thread.environmentId, thread.id)]: recovery,
    }));
    recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "armed", {
      threadId: thread.id,
    });
  };

  const onActivateFollowUpQueueItem = (itemId: string) => {
    if (!activeThread || !activeFollowUpThreadKey) return;
    const projectedHead = activeProjectedManualFollowUps[0] ?? null;
    if (projectedHead !== null) {
      if (projectedHead.id !== itemId) {
        recordFollowUpQueueDebugAttempt("manual-activate", "earlier-follow-up-has-priority", {
          threadId: activeThreadId,
          itemId,
        });
        return;
      }
      if (followUpQueueAction === "wait") {
        recordFollowUpQueueDebugAttempt("manual-activate", "queued-follow-up-not-ready", {
          threadId: activeThread.id,
          itemId,
        });
        return;
      }
      void dispatchProjectedManualFollowUp(
        activeThread,
        projectedHead,
        "manual-activate",
        "operator",
      );
      return;
    }
    const activeQueue =
      followUpQueueByThreadIdRef.current[activeFollowUpThreadKey] ?? EMPTY_FOLLOW_UP_QUEUE;
    if (!isQueuedFollowUpHead(activeQueue, itemId)) {
      recordFollowUpQueueDebugAttempt("manual-activate", "earlier-follow-up-has-priority", {
        threadId: activeThreadId,
        itemId,
      });
      return;
    }
    const item = activeQueue[0];
    if (!item) return;
    if (item.blockedReason !== null) {
      recordFollowUpQueueDebugAttempt("manual-activate", "queued-follow-up-blocked", {
        threadId: item.threadId,
        itemId: item.id,
      });
      return;
    }

    // Clicking a specific queued row is explicit delivery intent and is the
    // renderer equivalent of upstream's interrupt-and-submit path.
    updateManualStopBarrier(item.environmentId, item.threadId, null);
    const action = decideQueuedFollowUpAction({
      phase: followUpQueuePhase,
      liveSteerAvailable: activeProviderLiveSteerAvailable,
      canDispatchNow:
        followUpQueuePhase === "running"
          ? canActivateRunningFollowUpQueueAction
          : followUpQueueCanStartTurn,
    });

    if (action === "send") {
      void dispatchFollowUpTurnStartRef.current?.(item);
      return;
    }

    if (action === "steer") {
      const retryBlocker =
        activeThread !== undefined
          ? resolveAutomaticSteerRetryBlocker({
              item,
              thread: activeThread,
              phase: followUpQueuePhase,
            })
          : "review-active-turn";
      if (retryBlocker !== null) {
        recordFollowUpQueueDebugAttempt("manual-activate", retryBlocker, {
          threadId: item.threadId,
          itemId: item.id,
        });
        return;
      }
      void dispatchSteerSnapshot(item, { queuedItem: item });
      return;
    }

    recordFollowUpQueueDebugAttempt("manual-activate", "queued-follow-up-not-ready", {
      threadId: item.threadId,
      itemId: item.id,
    });
  };

  const requestLocalManualFollowUpCancellation = (item: FollowUpQueueItem): void => {
    const itemKey = manualFollowUpMapKey(item.environmentId, item.threadId, item.id);
    manualFollowUpCancellationRequestedKeysRef.current.add(itemKey);
    if (
      manualFollowUpCancellationRetryAfterMsRef.current.get(itemKey) === Number.POSITIVE_INFINITY
    ) {
      manualFollowUpCancellationRetryAfterMsRef.current.delete(itemKey);
    }
    setLocalManualFollowUpBlockedReason(
      item.environmentId,
      item.threadId,
      item.id,
      "Cancelling this queued follow-up…",
    );
    setManualFollowUpUiRevision((revision) => revision + 1);

    if (manualFollowUpDurablyReservedKeysRef.current.has(itemKey)) {
      void dispatchManualFollowUpCancellation(item.environmentId, item.threadId, item.id);
      return;
    }
    const reserveMayHaveCommitted =
      manualFollowUpEnqueueInFlightIdsRef.current.has(item.id) ||
      item.enqueueRetryAfterMs > 0 ||
      item.enqueueStatus === "reserving" ||
      item.enqueueStatus === "reserved" ||
      item.enqueueStatus === "submitting" ||
      item.enqueueStatus === "acknowledged";
    if (reserveMayHaveCommitted) {
      // The stable reserve command must settle before cancellation is sent.
      // Its dispatcher observes the cancellation request after every awaited
      // stage and skips payload serialization whenever possible.
      return;
    }

    // This item has never crossed the server boundary (or reserve was
    // definitively rejected), so removing only the local queue copy is safe.
    manualFollowUpCancellationRequestedKeysRef.current.delete(itemKey);
    manualFollowUpCancellationCommandsRef.current.delete(itemKey);
    manualFollowUpCancellationRetryAfterMsRef.current.delete(itemKey);
    removeFollowUpQueueItem(item.environmentId, item.threadId, item.id, true);
  };

  const onRemoveFollowUpQueueItem = (itemId: string) => {
    if (!activeThread) return;
    const projectedItem = activeProjectedManualFollowUps.find((item) => item.id === itemId);
    if (projectedItem) {
      if (projectedItem.status === "handoff") {
        void dismissProjectedManualFollowUpHandoff(activeThread, projectedItem);
      } else {
        void cancelProjectedManualFollowUp(activeThread, projectedItem);
      }
      return;
    }
    const localItem = activeLocalFollowUps.find((item) => item.id === itemId);
    if (localItem) {
      requestLocalManualFollowUpCancellation(localItem);
    }
  };

  const onClearFollowUpQueue = () => {
    if (!activeThread || !activeFollowUpThreadKey) return;
    const current =
      followUpQueueByThreadIdRef.current[activeFollowUpThreadKey] ?? EMPTY_FOLLOW_UP_QUEUE;
    for (const item of current) {
      requestLocalManualFollowUpCancellation(item);
    }
    const cancelableProjectedItems = activeProjectedManualFollowUps.filter(
      (item) => item.status !== "handoff",
    );
    if (cancelableProjectedItems.length > 0) {
      void (async () => {
        for (const item of cancelableProjectedItems) {
          await cancelProjectedManualFollowUp(activeThread, item);
        }
      })();
    }
  };

  const tryDispatchNextQueuedFollowUp = useCallback(
    (source = "state-change") => {
      const queuesByThreadId = followUpQueueByThreadIdRef.current;
      const queuedCount = Object.values(queuesByThreadId).reduce(
        (total, items) => total + items.length,
        0,
      );
      const nowMs = Date.now();
      for (const item of Object.values(queuesByThreadId).flat()) {
        const itemKey = manualFollowUpMapKey(item.environmentId, item.threadId, item.id);
        if (
          manualFollowUpCancellationRequestedKeysRef.current.has(itemKey) &&
          manualFollowUpDurablyReservedKeysRef.current.has(itemKey) &&
          !manualFollowUpCancellationInFlightKeysRef.current.has(itemKey) &&
          (manualFollowUpCancellationRetryAfterMsRef.current.get(itemKey) ?? 0) <= nowMs
        ) {
          void dispatchManualFollowUpCancellationRef.current?.(
            item.environmentId,
            item.threadId,
            item.id,
          );
          return true;
        }
      }
      for (const thread of allThreads) {
        const item = thread.manualFollowUps.find((entry) => {
          const itemKey = manualFollowUpMapKey(thread.environmentId, thread.id, entry.id);
          return (
            entry.status !== "handoff" &&
            manualFollowUpCancellationRequestedKeysRef.current.has(itemKey) &&
            !manualFollowUpCancellationInFlightKeysRef.current.has(itemKey) &&
            (manualFollowUpCancellationRetryAfterMsRef.current.get(itemKey) ?? 0) <= nowMs
          );
        });
        if (item) {
          void dispatchManualFollowUpCancellationRef.current?.(
            thread.environmentId,
            thread.id,
            item.id,
          );
          return true;
        }
      }

      const candidate = selectQueuedFollowUpDispatchCandidate<string, FollowUpQueueItem>({
        queuesByThreadId,
        preferredThreadId: activeFollowUpThreadKey,
        canStart: ({ item, queueLength }) => {
          if (
            item.enqueueStatus !== "pending" ||
            item.enqueueRetryAfterMs > Date.now() ||
            manualFollowUpEnqueueInFlightIdsRef.current.has(item.id)
          ) {
            return false;
          }
          const queuedThread = resolveQueuedFollowUpThread(item);
          if (!queuedThread) {
            return false;
          }
          const queuedPhase = resolveFollowUpQueuePhase({
            phase: derivePhase(queuedThread.session),
            latestTurn: queuedThread.latestTurn,
            activeTurnId: queuedThread.session?.activeTurnId ?? null,
            sessionUpdatedAt: queuedThread.session?.updatedAt ?? null,
          });
          return canAutoStartQueuedFollowUpTurn({
            queueLength,
            firstItemBlocked: false,
            // This command only persists the operator's intent. It must be
            // durable while the provider is still working; activation below
            // remains responsible for the safe start-or-steer boundary.
            isWorking: false,
            isConnecting: queuedPhase === "connecting",
            isEnvironmentUnavailable: isThreadEnvironmentUnavailable(queuedThread),
            isDispatchInFlight:
              queueDispatchInFlightRef.current ||
              queuedFollowUpPendingDispatchByThreadIdRef.current[
                followUpThreadMapKey(item.environmentId, item.threadId)
              ] !== undefined,
            manualStopBarrierActive:
              manualStopBarrierByThreadKeyRef.current[
                followUpThreadMapKey(item.environmentId, item.threadId)
              ] !== undefined,
          });
        },
      });
      if (candidate) {
        const dispatchFollowUpTurnStart = dispatchFollowUpTurnStartRef.current;
        if (dispatchFollowUpTurnStart === null) {
          recordFollowUpQueueDebugAttempt(source, "dispatch-ref-missing", {
            threadId: candidate.item.threadId,
            itemId: candidate.item.id,
          });
          return false;
        }
        recordFollowUpQueueDebugAttempt(source, "dispatch-started", {
          threadId: candidate.item.threadId,
          itemId: candidate.item.id,
        });
        void dispatchFollowUpTurnStart(candidate.item);
        return true;
      }

      const orderedThreads = activeThread
        ? [
            activeThread,
            ...allThreads.filter(
              (thread) =>
                thread.environmentId !== activeThread.environmentId ||
                thread.id !== activeThread.id,
            ),
          ]
        : allThreads;
      for (const queuedThread of orderedThreads) {
        const item = queuedThread.manualFollowUps[0];
        if (!item || item.status !== "queued" || queuedThread.latestTurn?.recovered === true) {
          continue;
        }
        const itemKey = manualFollowUpMapKey(queuedThread.environmentId, queuedThread.id, item.id);
        if (
          manualFollowUpActivationInFlightKeysRef.current.has(itemKey) ||
          pendingManualFollowUpCancellationKeysRef.current.has(itemKey)
        ) {
          continue;
        }
        const queuedPhase = resolveFollowUpQueuePhase({
          phase: derivePhase(queuedThread.session),
          latestTurn: queuedThread.latestTurn,
          activeTurnId: queuedThread.session?.activeTurnId ?? null,
          sessionUpdatedAt: queuedThread.session?.updatedAt ?? null,
        });
        // Enter stages durable operator intent. While a turn is active only an
        // explicit click on Steer may activate it; otherwise this state-change
        // effect consumes the queue immediately and erases the operator's
        // review/chaining window. Automatic FIFO draining resumes after the
        // active turn settles, still ahead of Auto Nudge.
        if (
          !canAutomaticallyActivateQueuedFollowUp(queuedPhase, {
            manualStopBarrierActive:
              manualStopBarrierByThreadKeyRef.current[
                followUpThreadMapKey(queuedThread.environmentId, queuedThread.id)
              ] !== undefined,
          })
        ) {
          continue;
        }
        if (queuedPhase === "connecting" || isThreadEnvironmentUnavailable(queuedThread)) {
          continue;
        }
        const dispatchProjectedManualFollowUp = dispatchProjectedManualFollowUpRef.current;
        if (dispatchProjectedManualFollowUp === null) {
          recordFollowUpQueueDebugAttempt(source, "durable-dispatch-ref-missing", {
            threadId: queuedThread.id,
            itemId: item.id,
          });
          return false;
        }
        void dispatchProjectedManualFollowUp(
          queuedThread,
          item,
          source,
          "automatic-after-settlement",
        );
        return true;
      }

      recordFollowUpQueueDebugAttempt(
        source,
        queuedCount === 0 ? "queue-empty" : "no-dispatchable-queued-thread",
      );
      return false;
    },
    [
      activeFollowUpThreadKey,
      activeThread,
      allThreads,
      isThreadEnvironmentUnavailable,
      recordFollowUpQueueDebugAttempt,
      resolveQueuedFollowUpThread,
    ],
  );

  useEffect(() => {
    tryDispatchNextQueuedFollowUp();
  }, [
    allThreads,
    dispatchGateRevision,
    followUpQueueByThreadId,
    queuedFollowUpPendingDispatchByThreadId,
    tryDispatchNextQueuedFollowUp,
  ]);

  useEffect(() => {
    if (totalFollowUpQueueLength === 0) {
      return;
    }
    const intervalId = window.setInterval(() => {
      tryDispatchNextQueuedFollowUp("watchdog");
    }, FOLLOW_UP_QUEUE_WATCHDOG_INTERVAL_MS);
    return () => window.clearInterval(intervalId);
  }, [totalFollowUpQueueLength, tryDispatchNextQueuedFollowUp]);

  const onInterrupt = async () => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread) return;
    const turnId = activeThread.session?.activeTurnId ?? undefined;
    updateManualStopBarrier(activeThread.environmentId, activeThread.id, {
      environmentId: activeThread.environmentId,
      threadId: activeThread.id,
      interruptedTurnId: turnId ?? activeThread.latestTurn?.turnId ?? null,
      requestedAt: new Date().toISOString(),
    });
    armPendingSteerInterruptRecovery(activeThread);
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.turn.interrupt",
        commandId: newCommandId(),
        threadId: activeThread.id,
        ...(turnId !== undefined ? { turnId } : {}),
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      const activeRecoveryKey = followUpThreadMapKey(activeThread.environmentId, activeThread.id);
      updatePendingSteerInterruptRecoveries((current) => {
        if (!(activeRecoveryKey in current)) {
          return current;
        }
        const next = { ...current };
        delete next[activeRecoveryKey];
        return next;
      });
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : "Failed to interrupt active turn.",
      );
    }
  };

  const onRespondToApproval = useCallback(
    async (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThreadId) return;

      setRespondingRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      await api.orchestration
        .dispatchCommand({
          type: "thread.approval.respond",
          commandId: newCommandId(),
          threadId: activeThreadId,
          requestId,
          decision,
          createdAt: new Date().toISOString(),
        })
        .catch((err: unknown) => {
          setThreadError(
            activeThreadId,
            err instanceof Error ? err.message : "Failed to submit approval decision.",
          );
        });
      setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
    },
    [activeThreadId, environmentId, setThreadError],
  );

  const onRespondToUserInput = useCallback(
    async (requestId: ApprovalRequestId, answers: Record<string, unknown>) => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThreadId) return;

      setRespondingUserInputRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      await api.orchestration
        .dispatchCommand({
          type: "thread.user-input.respond",
          commandId: newCommandId(),
          threadId: activeThreadId,
          requestId,
          answers,
          createdAt: new Date().toISOString(),
        })
        .catch((err: unknown) => {
          setThreadError(
            activeThreadId,
            err instanceof Error ? err.message : "Failed to submit user input.",
          );
        });
      setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    },
    [activeThreadId, environmentId, setThreadError],
  );

  const setActivePendingUserInputQuestionIndex = useCallback(
    (nextQuestionIndex: number) => {
      if (!activePendingUserInput) {
        return;
      }
      setPendingUserInputQuestionIndexByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: nextQuestionIndex,
      }));
    },
    [activePendingUserInput],
  );

  const onSelectActivePendingUserInputOption = useCallback(
    (questionId: string, optionLabel: string) => {
      if (!activePendingUserInput) {
        return;
      }
      setPendingUserInputAnswersByRequestId((existing) => {
        const question =
          (activePendingProgress?.activeQuestion?.id === questionId
            ? activePendingProgress.activeQuestion
            : undefined) ??
          activePendingUserInput.questions.find((entry) => entry.id === questionId);
        if (!question) {
          return existing;
        }

        return {
          ...existing,
          [activePendingUserInput.requestId]: {
            ...existing[activePendingUserInput.requestId],
            [questionId]: togglePendingUserInputOptionSelection(
              question,
              existing[activePendingUserInput.requestId]?.[questionId],
              optionLabel,
            ),
          },
        };
      });
      promptRef.current = "";
      readComposerHandle(composerRef)?.resetCursorState({ cursor: 0 });
    },
    [activePendingProgress?.activeQuestion, activePendingUserInput, composerRef],
  );

  const onChangeActivePendingUserInputCustomAnswer = useCallback(
    (
      questionId: string,
      value: string,
      nextCursor: number,
      expandedCursor: number,
      _cursorAdjacentToMention: boolean,
    ) => {
      if (!activePendingUserInput) {
        return;
      }
      promptRef.current = value;
      setPendingUserInputAnswersByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: {
          ...existing[activePendingUserInput.requestId],
          [questionId]: setPendingUserInputCustomAnswer(
            existing[activePendingUserInput.requestId]?.[questionId],
            value,
          ),
        },
      }));
      const snapshot = readComposerHandle(composerRef)?.readSnapshot();
      if (
        snapshot?.value !== value ||
        snapshot.cursor !== nextCursor ||
        snapshot.expandedCursor !== expandedCursor
      ) {
        readComposerHandle(composerRef)?.focusAt(nextCursor);
      }
    },
    [activePendingUserInput, composerRef],
  );

  const onAdvanceActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput || !activePendingProgress) {
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      if (activePendingResolvedAnswers) {
        void onRespondToUserInput(activePendingUserInput.requestId, activePendingResolvedAnswers);
      }
      return;
    }
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  }, [
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingUserInput,
    onRespondToUserInput,
    setActivePendingUserInputQuestionIndex,
  ]);

  const onPreviousActivePendingUserInputQuestion = useCallback(() => {
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  }, [activePendingProgress, setActivePendingUserInputQuestionIndex]);

  const onSubmitPlanFollowUp = useCallback(
    async ({
      text,
      interactionMode: nextInteractionMode,
    }: {
      text: string;
      interactionMode: "default" | "plan";
    }) => {
      const api = readEnvironmentApi(environmentId);
      if (
        !api ||
        !activeThread ||
        !isServerThread ||
        isSendBusy ||
        isComposerConnecting ||
        sendInFlightRef.current
      ) {
        return;
      }

      const trimmed = text.trim();
      if (!trimmed) {
        return;
      }

      const sendCtx = readComposerHandle(composerRef)?.getSendContext();
      if (!sendCtx) {
        return;
      }
      const {
        selectedProvider: ctxSelectedProvider,
        selectedModel: ctxSelectedModel,
        selectedProviderModels: ctxSelectedProviderModels,
        selectedPromptEffort: ctxSelectedPromptEffort,
        selectedModelSelection: ctxSelectedModelSelection,
      } = sendCtx;

      const threadIdForSend = activeThread.id;
      const messageIdForSend = newMessageId();
      const messageCreatedAt = new Date().toISOString();
      const outgoingMessageText = formatOutgoingPrompt({
        provider: ctxSelectedProvider,
        model: ctxSelectedModel,
        models: ctxSelectedProviderModels,
        effort: ctxSelectedPromptEffort,
        text: trimmed,
      });

      setSendInFlight(true);
      beginLocalDispatch({ preparingWorktree: false });
      setThreadError(threadIdForSend, null);

      pinTimelineToEndForLocalMessage();

      setOptimisticUserMessages((existing) => [
        ...existing,
        {
          id: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          createdAt: messageCreatedAt,
          streaming: false,
        },
      ]);

      try {
        await persistThreadSettingsForNextTurn({
          thread: activeThread,
          threadId: threadIdForSend,
          createdAt: messageCreatedAt,
          modelSelection: ctxSelectedModelSelection,
          runtimeMode,
          interactionMode: nextInteractionMode,
        });

        // Keep the mode toggle and plan-follow-up banner in sync immediately
        // while the same-thread implementation turn is starting.
        setComposerDraftInteractionMode(
          scopeThreadRef(activeThread.environmentId, threadIdForSend),
          nextInteractionMode,
        );

        await api.orchestration.dispatchCommand({
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            attachments: [],
          },
          modelSelection: ctxSelectedModelSelection,
          titleSeed: activeThread.title,
          runtimeMode,
          interactionMode: nextInteractionMode,
          ...(nextInteractionMode === "default" && activeProposedPlan
            ? {
                sourceProposedPlan: {
                  threadId: activeThread.id,
                  planId: activeProposedPlan.id,
                },
              }
            : {}),
          createdAt: messageCreatedAt,
        });
        // Optimistically open the plan sidebar when implementing (not refining).
        // "default" mode here means the agent is executing the plan, which produces
        // step-tracking activities that the sidebar will display.
        if (
          nextInteractionMode === "default" &&
          autoOpenPlanSidebar &&
          planSidebarOpenPreference === undefined
        ) {
          setPlanSidebarOpenForCurrentThread(true);
        }
        setSendInFlight(false);
      } catch (err) {
        setOptimisticUserMessages((existing) =>
          existing.filter((message) => message.id !== messageIdForSend),
        );
        setThreadError(
          threadIdForSend,
          describeSendFailureMessage(err, "Failed to send plan follow-up."),
        );
        setSendInFlight(false);
        resetLocalDispatch();
      }
    },
    [
      activeThread,
      activeProposedPlan,
      beginLocalDispatch,
      isComposerConnecting,
      isSendBusy,
      isServerThread,
      persistThreadSettingsForNextTurn,
      pinTimelineToEndForLocalMessage,
      resetLocalDispatch,
      runtimeMode,
      setComposerDraftInteractionMode,
      setSendInFlight,
      setThreadError,
      autoOpenPlanSidebar,
      planSidebarOpenPreference,
      setPlanSidebarOpenForCurrentThread,
      composerRef,
      environmentId,
    ],
  );

  const onImplementPlanInNewThread = useCallback(async () => {
    const api = readEnvironmentApi(environmentId);
    if (
      !api ||
      !activeThread ||
      !activeProject ||
      !activeProposedPlan ||
      !isServerThread ||
      isSendBusy ||
      isComposerConnecting ||
      activeEnvironmentUnavailable ||
      sendInFlightRef.current
    ) {
      return;
    }

    const sendCtx = readComposerHandle(composerRef)?.getSendContext();
    if (!sendCtx) {
      return;
    }
    const {
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
    } = sendCtx;

    const createdAt = new Date().toISOString();
    const nextThreadId = newThreadId();
    const planMarkdown = activeProposedPlan.planMarkdown;
    const implementationPrompt = buildPlanImplementationPrompt(planMarkdown);
    const outgoingImplementationPrompt = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: implementationPrompt,
    });
    const nextThreadTitle = truncate(buildPlanImplementationThreadTitle(planMarkdown));
    const nextThreadModelSelection: ModelSelection = ctxSelectedModelSelection;

    setSendInFlight(true);
    beginLocalDispatch({ preparingWorktree: false });
    const finish = () => {
      setSendInFlight(false);
      resetLocalDispatch();
    };

    await api.orchestration
      .dispatchCommand({
        type: "thread.create",
        commandId: newCommandId(),
        threadId: nextThreadId,
        projectId: activeProject.id,
        title: nextThreadTitle,
        modelSelection: nextThreadModelSelection,
        runtimeMode,
        interactionMode: "default",
        branch: activeThreadBranch,
        worktreePath: activeThread.worktreePath,
        createdAt,
      })
      .then(() => {
        return api.orchestration.dispatchCommand({
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId: nextThreadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: outgoingImplementationPrompt,
            attachments: [],
          },
          modelSelection: ctxSelectedModelSelection,
          titleSeed: nextThreadTitle,
          runtimeMode,
          interactionMode: "default",
          sourceProposedPlan: {
            threadId: activeThread.id,
            planId: activeProposedPlan.id,
          },
          createdAt,
        });
      })
      .then(() => {
        return waitForStartedServerThread(scopeThreadRef(activeThread.environmentId, nextThreadId));
      })
      .then(() => {
        // Signal that the plan sidebar should open on the new thread when enabled.
        planSidebarOpenOnNextThreadRef.current = autoOpenPlanSidebar;
        return navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: activeThread.environmentId,
            threadId: nextThreadId,
          },
        });
      })
      .catch(async (err: unknown) => {
        await api.orchestration
          .dispatchCommand({
            type: "thread.delete",
            commandId: newCommandId(),
            threadId: nextThreadId,
          })
          .catch(() => undefined);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start implementation thread",
            description:
              err instanceof Error
                ? err.message
                : "An error occurred while creating the new thread.",
          }),
        );
      })
      .then(finish, finish);
  }, [
    activeProject,
    activeProposedPlan,
    activeThreadBranch,
    activeThread,
    beginLocalDispatch,
    activeEnvironmentUnavailable,
    isComposerConnecting,
    isSendBusy,
    isServerThread,
    navigate,
    resetLocalDispatch,
    runtimeMode,
    setSendInFlight,
    autoOpenPlanSidebar,
    composerRef,
    environmentId,
  ]);

  const onProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (!activeThread) return;
      // Look up the configured instance so model normalization and custom
      // model lookup stay scoped to that exact instance. Unknown instance ids
      // are rejected by returning early; the server remains authoritative too.
      const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
      const resolvedDriverKind = entry?.driver ?? null;
      if (
        lockedProvider !== null &&
        resolvedDriverKind !== null &&
        resolvedDriverKind !== lockedProvider
      ) {
        scheduleComposerFocus();
        return;
      }
      if (lockedProvider !== null && activeThread.session?.providerInstanceId) {
        const currentEntry = providerStatuses.find(
          (snapshot) => snapshot.instanceId === activeThread.session?.providerInstanceId,
        );
        if (
          currentEntry?.continuation?.groupKey &&
          entry?.continuation?.groupKey &&
          currentEntry.continuation.groupKey !== entry.continuation.groupKey
        ) {
          scheduleComposerFocus();
          return;
        }
      }
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        scheduleComposerFocus();
        return;
      }
      const nextModelSelection: ModelSelection = {
        instanceId,
        model: resolvedModel,
      };
      setComposerDraftModelSelection(
        scopeThreadRef(activeThread.environmentId, activeThread.id),
        nextModelSelection,
      );
      setStickyComposerModelSelection(nextModelSelection);
      scheduleComposerFocus();
    },
    [
      activeThread,
      lockedProvider,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      setStickyComposerModelSelection,
      providerStatuses,
      settings,
    ],
  );
  const onPersistThreadModelSelection = useCallback(
    async (modelSelection: ModelSelection) => {
      if (!activeThread) return;
      const api = readEnvironmentApi(activeThread.environmentId);
      if (!api) return;
      await api.orchestration.dispatchCommand({
        type: "thread.meta.update",
        commandId: newCommandId(),
        threadId: activeThread.id,
        modelSelection,
      });
    },
    [activeThread],
  );
  const onEnvModeChange = useCallback(
    (mode: DraftThreadEnvMode) => {
      if (canOverrideServerThreadEnvMode) {
        setPendingServerThreadEnvMode(mode);
        scheduleComposerFocus();
        return;
      }
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, {
          envMode: mode,
          ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
        });
      }
      scheduleComposerFocus();
    },
    [
      canOverrideServerThreadEnvMode,
      composerDraftTarget,
      draftThread?.worktreePath,
      isLocalDraftThread,
      setPendingServerThreadEnvMode,
      scheduleComposerFocus,
      setDraftThreadContext,
    ],
  );

  const onExpandTimelineImage = useCallback((preview: ExpandedImagePreview) => {
    setExpandedImage(preview);
  }, []);
  // Both the Map and the revert handler are read from refs at call-time so
  // the callback reference is fully stable and never busts context identity.
  const revertTurnCountRef = useRef(revertTurnCountByUserMessageId);
  revertTurnCountRef.current = revertTurnCountByUserMessageId;
  const onRevertToTurnCountRef = useRef(onRevertToTurnCount);
  onRevertToTurnCountRef.current = onRevertToTurnCount;
  const onRevertUserMessage = useCallback((messageId: MessageId) => {
    const targetTurnCount = revertTurnCountRef.current.get(messageId);
    if (typeof targetTurnCount !== "number") {
      return;
    }
    void onRevertToTurnCountRef.current(targetTurnCount);
  }, []);

  // Empty state: no active thread
  if (!activeThread) {
    return <NoActiveThreadState />;
  }

  const shouldRenderPlanSidebar = planSidebarOpen && hasPlanSidebarContent;

  return (
    <div
      className="group/chat-view flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
      data-chat-view-shell="true"
      data-chat-presentation={isMobile ? "mobile" : "desktop"}
    >
      {/* Top bar — hidden while the mobile composer has the on-screen keyboard
          open (data attribute set by ChatComposer) to maximize vertical room. */}
      <header
        data-chat-view-header="true"
        className={cn(
          "border-b border-border group-has-[[data-chat-composer-keyboard-open=true]]/chat-view:hidden",
          isElectron
            ? cn(
                "drag-region flex h-[52px] items-center px-3 wco:h-[env(titlebar-area-height)]",
                !isMobile && "sm:px-5",
                reserveTitleBarControlInset &&
                  "wco:pr-[calc(100vw-env(titlebar-area-width)-env(titlebar-area-x)+1em)]",
              )
            : cn(
                "pb-2 pl-[calc(env(safe-area-inset-left)+0.75rem)] pr-[calc(env(safe-area-inset-right)+0.75rem)] pt-2",
                !isMobile &&
                  "sm:pb-3 sm:pl-[calc(env(safe-area-inset-left)+1.25rem)] sm:pr-[calc(env(safe-area-inset-right)+1.25rem)] sm:pt-3",
              ),
        )}
      >
        <ChatHeader
          activeThreadEnvironmentId={activeThread.environmentId}
          activeThreadTitle={activeThread.title}
          activeProjectName={activeProject?.name}
          isGitRepo={isGitRepo}
          openInCwd={gitCwd}
          keybindings={keybindings}
          availableEditors={availableEditors}
          terminal={terminal}
          diffToggleShortcutLabel={diffPanelShortcutLabel}
          diffOpen={diffOpen}
          onToggleDiff={onToggleDiff}
        />
        {activeWorkspaceRoot ? (
          <button
            type="button"
            className="ml-auto rounded px-2 py-1 text-xs hover:bg-muted"
            onClick={() => setWorkspaceObservatoryOpen(true)}
          >
            Observe workspace
          </button>
        ) : null}
      </header>

      {/* Error banner */}
      <ProviderStatusBanner status={activeProviderStatus} />
      <ThreadErrorBanner
        error={activeThread.error}
        onDismiss={() => setThreadError(activeThread.id, null)}
      />
      {/* Main content area with optional plan sidebar */}
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* Chat column */}
        <div className="@container/chat-column relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            aria-hidden="true"
            className={cn(
              "cafe-composer-width pointer-events-none absolute inset-y-0 left-[calc(env(safe-area-inset-left)+0.75rem)] right-[calc(env(safe-area-inset-right)+0.75rem)] z-0 mx-auto",
              !isMobile &&
                "sm:left-[calc(env(safe-area-inset-left)+1.25rem)] sm:right-[calc(env(safe-area-inset-right)+1.25rem)]",
            )}
            data-chat-manuscript-scrim="true"
          />
          {/* Messages Wrapper */}
          <div ref={registerChatAnchor} className="relative z-10 flex min-h-0 flex-1 flex-col">
            {activeProject ? (
              <ProjectTelemetryGraph
                environmentId={activeProject.environmentId}
                hideUnavailableGraphs={settings.projectTelemetryHideUnavailableGraphs}
                onHideUnavailableGraphsChange={(checked) =>
                  updateSettings({ projectTelemetryHideUnavailableGraphs: checked })
                }
                projectId={activeProject.id}
                projectName={activeProject.name}
              />
            ) : null}
            {/* Messages — LegendList handles virtualization and scrolling internally */}
            <MessagesTimeline
              key={activeThread.id}
              isWorking={isWorking}
              activeTurnInProgress={isWorking || !latestTurnSettled}
              activeTurnId={activeLatestTurn?.turnId ?? null}
              activeTurnStartedAt={activeWorkStartedAt}
              listRef={legendListRef}
              timelineEntries={timelineEntries}
              historicalWorkLogSummariesByTurnId={historicalWorkLogSummariesByTurnId}
              completionDividerAfterEntryId={completionDividerAfterEntryId}
              completionSummary={completionSummary}
              activeThreadId={activeThread.id}
              activeThreadEnvironmentId={activeThread.environmentId}
              revertTurnCountByUserMessageId={revertTurnCountByUserMessageId}
              onRevertUserMessage={onRevertUserMessage}
              isRevertingCheckpoint={isRevertingCheckpoint}
              onImageExpand={onExpandTimelineImage}
              activeProvider={activeThread.session?.provider ?? null}
              markdownCwd={gitCwd ?? undefined}
              additionalWorkspaceRoots={activeProject?.additionalWorkspaceRoots ?? []}
              timestampFormat={timestampFormat}
              workspaceRoot={activeWorkspaceRoot}
              skills={activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS}
              stickToEndRevision={stickTimelineToEndRevision}
              autoFollowTail={timelineAutoFollowTail}
              onIsAtEndChange={onIsAtEndChange}
              onUserScrollIntent={onTimelineUserScrollIntent}
              {...(desktopDebugEnabled
                ? { onDebugScrollEvent: recordTimelineScrollDebugEvent }
                : {})}
            />

            {/* scroll to bottom pill — shown when user has scrolled away from the bottom */}
            <ChatMediaOverlay />
            {showScrollToBottom && (
              <div className="pointer-events-none absolute bottom-1 left-1/2 z-30 flex -translate-x-1/2 justify-center py-1.5">
                <button
                  type="button"
                  onClick={() => scrollToEnd(true)}
                  className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border/60 bg-card px-3 py-1 text-muted-foreground text-xs shadow-sm transition-colors hover:border-border hover:text-foreground hover:cursor-pointer"
                >
                  <ChevronDownIcon className="size-3.5" />
                  Scroll to bottom
                </button>
              </div>
            )}
          </div>

          {/* Input bar */}
          <div
            data-chat-input-bar="true"
            className={cn(
              "relative z-10 pl-[calc(env(safe-area-inset-left)+0.75rem)] pr-[calc(env(safe-area-inset-right)+0.75rem)] pt-1.5",
              !isMobile &&
                "sm:pl-[calc(env(safe-area-inset-left)+1.25rem)] sm:pr-[calc(env(safe-area-inset-right)+1.25rem)] sm:pt-2",
              // NOTE: intentionally NOT adding env(safe-area-inset-bottom) here.
              // Mobile browsers (e.g. Firefox Android) already exclude the system
              // nav bar from the viewport yet still report a non-zero
              // safe-area-inset-bottom, so adding it inserts ~48px of phantom empty
              // space below the composer. On desktop the inset is 0, so this is
              // identical to the previous behavior there.
              isGitRepo ? "pb-1" : cn("pb-3", !isMobile && "sm:pb-4"),
            )}
          >
            <div className="relative isolate">
              <ComposerBannerStack className="relative z-0" items={composerBannerItems} />
              {generationRate ? (
                <div className="cafe-composer-width mx-auto flex justify-end pb-1">
                  <span
                    className="text-xs text-muted-foreground tabular-nums"
                    title="Measured output tokens per second"
                    data-chat-generation-rate="true"
                  >
                    {formatTokensPerSecond(generationRate)} tokens/s
                  </span>
                </div>
              ) : null}
              <div className="relative z-10">
                {settings.showComposerThreadAutomationControls ? (
                  <div
                    className="cafe-composer-width mx-auto grid w-full min-w-0 grid-cols-1 items-start gap-2 sm:grid-cols-2"
                    data-composer-thread-automation-controls="true"
                  >
                    <AutoNudgeControl
                      mode={autoNudgeMode}
                      disabled={!isServerThread || !activeAutoNudgeConfig}
                      arming={autoNudgeArming}
                      backgroundEnabled={activeAutoNudgeConfig?.backgroundContinuation ?? false}
                      roundsDispatched={activeAutoNudgeConfig?.roundsDispatched ?? 0}
                      maxRounds={activeAutoNudgeConfig?.maxRounds ?? 5}
                      globallySuppressed={autoNudgeSuppressed}
                      promptScopeKey={autoNudgeContextKey ?? routeThreadKey}
                      persistedPrompt={activeAutoNudgeConfig?.prompt ?? ""}
                      promptMaxLength={THREAD_AUTO_NUDGE_PROMPT_MAX_CHARS}
                      promptSaving={autoNudgePendingWrite?.kind === "prompt"}
                      promptEditable={Boolean(isServerThread && activeAutoNudgeConfig)}
                      onSavePrompt={onSaveAutoNudgePrompt}
                      limitsSaving={autoNudgePendingWrite?.kind === "limits"}
                      onSaveLimits={onSaveAutoNudgeLimits}
                      onModeChange={onAutoNudgeModeChange}
                      onBackgroundChange={onAutoNudgeBackgroundChange}
                      onStop={onStopAutoNudgeThread}
                      onEmergencyStopAll={onEmergencyStopAllAutoNudge}
                      onAllowAutoNudgeAgain={onAllowAutoNudgeAgain}
                    />
                    <IdleThreadGuardControl
                      scope={
                        isServerThread && activeThread
                          ? {
                              environmentId: activeThread.environmentId,
                              threadId: activeThread.id,
                            }
                          : null
                      }
                      disabled={!isServerThread || !activeThread}
                    />
                  </div>
                ) : null}
                <ChatComposer
                  composerRef={composerRef}
                  composerDraftTarget={composerDraftTarget}
                  environmentId={environmentId}
                  routeKind={routeKind}
                  routeThreadRef={routeThreadRef}
                  draftId={draftId}
                  activeThreadId={activeThreadId}
                  activeThreadEnvironmentId={activeThread?.environmentId}
                  activeThread={activeThread}
                  isServerThread={isServerThread}
                  isLocalDraftThread={isLocalDraftThread}
                  phase={phase}
                  isConnecting={isComposerConnecting}
                  isSendBusy={isSendBusy}
                  isPreparingWorktree={isPreparingWorktree}
                  environmentUnavailable={activeEnvironmentUnavailableState}
                  activePendingApproval={activePendingApproval}
                  pendingApprovals={pendingApprovals}
                  pendingUserInputs={pendingUserInputs}
                  activePendingProgress={activePendingProgress}
                  activePendingResolvedAnswers={activePendingResolvedAnswers}
                  activePendingIsResponding={activePendingIsResponding}
                  activePendingDraftAnswers={activePendingDraftAnswers}
                  activePendingQuestionIndex={activePendingQuestionIndex}
                  respondingRequestIds={respondingRequestIds}
                  showPlanFollowUpPrompt={showPlanFollowUpPrompt}
                  activeProposedPlan={activeProposedPlan}
                  activePlan={activePlan as { turnId?: TurnId } | null}
                  sidebarProposedPlan={sidebarProposedPlan as { turnId?: TurnId } | null}
                  planSidebarLabel="Plan / Workflow"
                  planSidebarOpen={shouldRenderPlanSidebar}
                  goalControlsSupported={goalControlsSupported}
                  runtimeMode={runtimeMode}
                  interactionMode={interactionMode}
                  lockedProvider={lockedProvider}
                  providerStatuses={providerStatuses as ServerProvider[]}
                  activeProjectDefaultModelSelection={activeProject?.defaultModelSelection}
                  activeThreadModelSelection={activeThread?.modelSelection}
                  activeThreadActivities={activeThread?.activities}
                  resolvedTheme={resolvedTheme}
                  settings={settings}
                  keybindings={keybindings}
                  gitCwd={gitCwd}
                  followUpQueueItems={followUpQueueViewItems}
                  steeringFollowUpItems={steeringFollowUpViewItems}
                  followUpQueueActionLabel={followUpQueueActionLabel}
                  followUpQueueActionTitle={followUpQueueActionTitle}
                  followUpQueueActionEnabled={followUpQueueActionEnabled}
                  promptRef={promptRef}
                  composerImagesRef={composerImagesRef}
                  shouldAutoScrollRef={isAtEndRef}
                  scheduleStickToBottom={scrollToEnd}
                  onSend={onSend}
                  onSteer={onSteer}
                  onToggleFollowUpQueueItem={onToggleFollowUpQueueItem}
                  onActivateFollowUpQueueItem={onActivateFollowUpQueueItem}
                  onRemoveFollowUpQueueItem={onRemoveFollowUpQueueItem}
                  onClearFollowUpQueue={onClearFollowUpQueue}
                  onInterrupt={onInterrupt}
                  onImplementPlanInNewThread={onImplementPlanInNewThread}
                  onRespondToApproval={onRespondToApproval}
                  onSelectActivePendingUserInputOption={onSelectActivePendingUserInputOption}
                  onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
                  onPreviousActivePendingUserInputQuestion={
                    onPreviousActivePendingUserInputQuestion
                  }
                  onChangeActivePendingUserInputCustomAnswer={
                    onChangeActivePendingUserInputCustomAnswer
                  }
                  onProviderModelSelect={onProviderModelSelect}
                  onPersistThreadModelSelection={onPersistThreadModelSelection}
                  toggleInteractionMode={toggleInteractionMode}
                  handleRuntimeModeChange={handleRuntimeModeChange}
                  handleInteractionModeChange={handleInteractionModeChange}
                  togglePlanSidebar={togglePlanSidebar}
                  onOpenGoalDialog={openThreadGoalDialog}
                  scheduleComposerFocus={scheduleComposerFocus}
                  onManualActivity={recordManualAutoNudgeActivity}
                  setThreadError={setThreadError}
                  onExpandImage={onExpandTimelineImage}
                />
              </div>
            </div>
            {isGitRepo && (
              <BranchToolbar
                environmentId={activeThread.environmentId}
                threadId={activeThread.id}
                {...(routeKind === "draft" && draftId ? { draftId } : {})}
                onEnvModeChange={onEnvModeChange}
                {...(canOverrideServerThreadEnvMode ? { effectiveEnvModeOverride: envMode } : {})}
                {...(canOverrideServerThreadEnvMode
                  ? {
                      activeThreadBranchOverride: activeThreadBranch,
                      onActiveThreadBranchOverrideChange: setPendingServerThreadBranch,
                    }
                  : {})}
                envLocked={envLocked}
                onComposerFocusRequest={scheduleComposerFocus}
                {...(canCheckoutPullRequestIntoThread
                  ? { onCheckoutPullRequestRequest: openPullRequestDialog }
                  : {})}
                {...(hasMultipleEnvironments ? { onEnvironmentChange } : {})}
                availableEnvironments={logicalProjectEnvironments}
              />
            )}
          </div>

          {pullRequestDialogState ? (
            <PullRequestThreadDialog
              key={pullRequestDialogState.key}
              open
              environmentId={activeThread.environmentId}
              threadId={activeThread.id}
              cwd={activeProject?.cwd ?? null}
              initialReference={pullRequestDialogState.initialReference}
              onOpenChange={(open) => {
                if (!open) {
                  closePullRequestDialog();
                }
              }}
              onPrepared={handlePreparedPullRequestThread}
            />
          ) : null}
        </div>
        {/* end chat column */}

        {/* Plan sidebar */}
        {shouldRenderPlanSidebar && !shouldUsePlanSidebarSheet ? (
          <PlanSidebar
            activePlan={activePlan}
            activeProposedPlan={sidebarProposedPlan}
            label={planSidebarLabel}
            environmentId={environmentId}
            markdownCwd={gitCwd ?? undefined}
            workspaceRoot={activeWorkspaceRoot}
            timestampFormat={timestampFormat}
            activeTab={rightPanelTab}
            workflowSnapshot={workflowSnapshot}
            workflowNodeExpandedById={workflowNodeExpandedById}
            workflowObservatoryEnabled={workflowObservatoryAvailable}
            workflowStallWarningSeconds={settings.workflowStallWarningSeconds}
            mode="sidebar"
            onClose={closePlanSidebar}
            onActiveTabChange={handleRightPanelTabChange}
            onWorkflowNodeExpandedChange={handleWorkflowNodeExpandedChange}
          />
        ) : null}
      </div>
      {/* end horizontal flex container */}

      {shouldUsePlanSidebarSheet && hasPlanSidebarContent ? (
        <RightPanelSheet open={shouldRenderPlanSidebar} onClose={closePlanSidebar}>
          <PlanSidebar
            activePlan={activePlan}
            activeProposedPlan={sidebarProposedPlan}
            label={planSidebarLabel}
            environmentId={environmentId}
            markdownCwd={gitCwd ?? undefined}
            workspaceRoot={activeWorkspaceRoot}
            timestampFormat={timestampFormat}
            activeTab={rightPanelTab}
            workflowSnapshot={workflowSnapshot}
            workflowNodeExpandedById={workflowNodeExpandedById}
            workflowObservatoryEnabled={workflowObservatoryAvailable}
            workflowStallWarningSeconds={settings.workflowStallWarningSeconds}
            mode="sheet"
            onClose={closePlanSidebar}
            onActiveTabChange={handleRightPanelTabChange}
            onWorkflowNodeExpandedChange={handleWorkflowNodeExpandedChange}
          />
        </RightPanelSheet>
      ) : null}

      {expandedImage && (
        <ExpandedImageDialog preview={expandedImage} onClose={closeExpandedImage} />
      )}
      <WorkspaceObservatory
        open={workspaceObservatoryOpen}
        onOpenChange={setWorkspaceObservatoryOpen}
        environmentId={environmentId}
        workspaceRoot={activeWorkspaceRoot}
      />
      {activeThread && goalControlsSupported ? (
        <ThreadGoalDialog
          open={threadGoalDialog.open}
          requestRevision={threadGoalDialog.revision}
          mode={threadGoalDialog.mode}
          seedObjective={threadGoalDialog.seedObjective}
          confirmReplacement={threadGoalDialog.confirmReplacement}
          goal={activeThread.goal ?? null}
          activeTurnStartedAt={activeThread.latestTurn?.startedAt ?? null}
          isTurnRunning={phase === "running"}
          onOpenChange={(open) => {
            if (!open) {
              closeThreadGoalDialog();
            }
          }}
          onSetGoal={setThreadGoal}
          onClearGoal={clearThreadGoal}
        />
      ) : null}
    </div>
  );
}
