/**
 * ProviderServiceLive - Cross-provider orchestration layer.
 *
 * Routes validated transport/API calls to provider adapters through
 * `ProviderAdapterRegistry` and `ProviderSessionDirectory`, and exposes a
 * unified provider event stream for subscribers.
 *
 * It does not implement provider protocol details (adapter concern).
 *
 * @module ProviderServiceLive
 */
import {
  CodexExperimentalInput,
  CodexThreadAttachmentsInput,
  EventId,
  GROK_API_DRIVER_KIND,
  NonNegativeInt,
  ThreadId,
  type ProviderInteractionMode,
  ProviderInterruptTurnInput,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderSendTurnInput,
  ProviderSessionStartInput,
  ProviderThreadGoalClearInput,
  ProviderThreadGoalGetInput,
  ProviderThreadGoalSetInput,
  PROVIDER_THREAD_GOAL_MAX_OBJECTIVE_CODE_POINTS,
  ServerProviderRuntimeRestartInput,
  ProviderSteerTurnInput,
  ProviderStopSessionInput,
  type TurnId,
  type ProviderSessionRuntimeStatus,
  type ProviderInstanceId,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
} from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import {
  ASSISTANT_COMPLETION_MAX_BYTES,
  compactProviderRuntimeEvent,
  isProviderAssistantCompletion,
  isProviderAssistantTextDelta,
} from "@cafecode/shared/providerRuntimeEventCompaction";
import { randomUUID } from "node:crypto";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Semaphore from "@cafecode/shared/InterruptSafeSemaphore";
import * as Stream from "effect/Stream";

import { compactTurnDiffEventForJournal } from "../../providerDaemon/ProviderJournalEventCompaction.ts";
import {
  increment,
  providerMetricAttributes,
  providerRuntimeEventsTotal,
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  providerTurnMetricAttributes,
  withMetrics,
} from "../../observability/Metrics.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  type ProviderAdapterError,
  ProviderValidationError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import {
  makeProviderRuntimeOwnerPayload,
  PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS,
  type ProviderRuntimeOwnerEvidence,
} from "../providerRuntimeOwnerEvidence.ts";
import {
  readPersistedAdditionalDirectories,
  readPersistedCwd,
  readPersistedModelSelection,
} from "../providerRuntimeBindingPayload.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../Services/ProviderSessionDirectory.ts";
import { type EventNdjsonLogger } from "./EventNdjsonLogger.ts";
import { ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { closeAgentBrowserBridge, getAgentBrowserBridge } from "../AgentBrowserBridge.ts";
import { withTaskContinuityGuidance } from "../TaskContinuity.ts";
const isProviderAdapterProcessError = Schema.is(ProviderAdapterProcessError);
// Keep a last-resort bound for routing and drivers without native deadlines.
// Codex and Claude keep their own receipt handlers alive past the caller's wait.
const PROVIDER_INTERRUPT_DEADLINE = "27 seconds";
// Codex historically rejected missing native threads with "no rollout found".
// As of rust-v0.149.1, thread-store can instead reject the same stale cursor
// while resolving its persisted JSONL path. Both errors prove that this known
// resume cursor is unusable; they do not justify retrying unrelated process
// failures. The caller additionally requires a persisted cursor and retries
// exactly once without it, preserving a bounded and fail-closed recovery path.
const CODEX_REJECTED_RESUME_CURSOR_PATTERN =
  /\b(?:no rollout found for thread id|failed to resolve rollout path)\b/i;
const CLAUDE_REJECTED_RESUME_CURSOR_PATTERN =
  /\b(?:no conversation found with session id|no message found with message\.uuid|invalid resume|resume session .*not found|conversation .*not found)\b/i;
const CLAUDE_PROCESS_EXITED_PATTERN = /\bClaude Code process exited with code\b/i;

export interface ProviderServiceLiveOptions {
  readonly canonicalEventLogger?: EventNdjsonLogger;
  /** The detached daemon and supervisor have one durable journal consumer. */
  readonly boundedJournalHandoff?: boolean;
}

const ProviderRollbackConversationInput = Schema.Struct({
  threadId: ThreadId,
  numTurns: NonNegativeInt,
});

const ProviderReadThreadInput = Schema.Struct({
  threadId: ThreadId,
});

const ProviderRuntimeRestartInput = ServerProviderRuntimeRestartInput;
const PROVIDER_ADAPTER_EVENT_STREAM_RESTART_DELAY = Duration.millis(500);

function toValidationError(
  operation: string,
  issue: string,
  cause?: unknown,
): ProviderValidationError {
  return new ProviderValidationError({
    operation,
    issue,
    ...(cause !== undefined ? { cause } : {}),
  });
}

const decodeInputOrValidationError = <S extends Schema.Top>(input: {
  readonly operation: string;
  readonly schema: S;
  readonly payload: unknown;
}) => {
  const decodeProviderRequestInput = Schema.decodeUnknownEffect(input.schema);
  return decodeProviderRequestInput(input.payload).pipe(
    Effect.mapError(
      (schemaError) =>
        new ProviderValidationError({
          operation: input.operation,
          issue: SchemaIssue.makeFormatterDefault()(schemaError.issue),
          cause: schemaError,
        }),
    ),
  );
};

function toRuntimeStatus(session: ProviderSession): "starting" | "running" | "stopped" | "error" {
  switch (session.status) {
    case "connecting":
      return "starting";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    case "running":
    default:
      return "running";
  }
}

function errorMessageChain(error: unknown): string {
  if (error instanceof Error) {
    const cause = "cause" in error ? (error as { readonly cause?: unknown }).cause : undefined;
    return cause === undefined ? error.message : `${error.message}\n${errorMessageChain(cause)}`;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const message = typeof record.message === "string" ? record.message : String(error);
    return record.cause === undefined ? message : `${message}\n${errorMessageChain(record.cause)}`;
  }
  return String(error);
}

function isRejectedResumeCursorError(input: {
  readonly provider: ProviderDriverKind;
  readonly error: unknown;
}): boolean {
  if (!isProviderAdapterProcessError(input.error)) {
    return false;
  }

  const message = errorMessageChain(input.error);
  if (input.provider === ProviderDriverKind.make("codex")) {
    return CODEX_REJECTED_RESUME_CURSOR_PATTERN.test(message);
  }

  if (input.provider === ProviderDriverKind.make("claudeAgent")) {
    // Claude Code sometimes reports a stale resume cursor as a specific
    // "No conversation/message found" SDK error, and sometimes only as an
    // early process exit. This recovery is gated by the caller's known
    // resume-cursor attempt, so a model/auth error is retried only once and
    // still surfaces if the fresh start also fails.
    return (
      CLAUDE_REJECTED_RESUME_CURSOR_PATTERN.test(message) ||
      CLAUDE_PROCESS_EXITED_PATTERN.test(message)
    );
  }

  return false;
}

function rejectedResumeCursorRecoveryReason(provider: ProviderDriverKind): string {
  return provider === ProviderDriverKind.make("codex")
    ? "Provider rejected the persisted Codex rollout id; starting a fresh session."
    : "Provider rejected the persisted Claude resume session; starting a fresh session.";
}

function toRuntimePayloadFromSession(
  session: ProviderSession,
  runtimeOwner: Omit<ProviderRuntimeOwnerEvidence, "runtimeOwnerHeartbeatAt">,
  runtimeOwnerHeartbeatAt: string,
  extra?: {
    readonly modelSelection?: unknown;
    readonly lastRuntimeEvent?: string;
    readonly lastRuntimeEventAt?: string;
  },
): Record<string, unknown> {
  return {
    cwd: session.cwd ?? null,
    additionalDirectories: session.additionalDirectories ?? [],
    model: session.model ?? null,
    activeTurnId: session.activeTurnId ?? null,
    lastError: session.lastError ?? null,
    ...(extra?.modelSelection !== undefined ? { modelSelection: extra.modelSelection } : {}),
    ...(extra?.lastRuntimeEvent !== undefined ? { lastRuntimeEvent: extra.lastRuntimeEvent } : {}),
    ...(extra?.lastRuntimeEventAt !== undefined
      ? { lastRuntimeEventAt: extra.lastRuntimeEventAt }
      : {}),
    ...makeProviderRuntimeOwnerPayload(runtimeOwner, runtimeOwnerHeartbeatAt),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runtimeStatusFromEvent(
  event: ProviderRuntimeEvent,
): ProviderSessionRuntimeStatus | undefined {
  const payload: Record<string, unknown> = isRecord(event.payload) ? event.payload : {};
  const state = typeof payload.state === "string" ? payload.state : undefined;

  switch (event.type) {
    case "session.state.changed":
      if (state === "starting") return "starting";
      if (state === "error") return "error";
      return "running";
    case "session.started":
    case "thread.started":
    case "turn.started":
      return "running";
    case "turn.completed":
      return state === "failed" ? "error" : "running";
    case "turn.aborted":
      return "running";
    case "session.exited":
      return "stopped";
    case "runtime.error":
      return "error";
    default:
      return undefined;
  }
}

function runtimeActiveTurnIdFromEvent(event: ProviderRuntimeEvent): TurnId | null | undefined {
  switch (event.type) {
    case "turn.started":
      return event.turnId ?? null;
    case "turn.completed":
    case "turn.aborted":
    case "session.exited":
      return null;
    case "runtime.error":
      return event.turnId ?? null;
    default:
      return undefined;
  }
}

function runtimeLastErrorFromEvent(event: ProviderRuntimeEvent): string | null | undefined {
  const payload: Record<string, unknown> = isRecord(event.payload) ? event.payload : {};
  switch (event.type) {
    case "session.state.changed":
      if (payload.state !== "error") return undefined;
      return typeof payload.reason === "string" && payload.reason.trim().length > 0
        ? payload.reason
        : "Provider session error";
    case "turn.completed":
      if (payload.state !== "failed") return null;
      return typeof payload.errorMessage === "string" && payload.errorMessage.trim().length > 0
        ? payload.errorMessage
        : "Turn failed";
    case "turn.aborted":
      return typeof payload.reason === "string" && payload.reason.trim().length > 0
        ? payload.reason
        : "Turn aborted";
    case "runtime.error":
      return typeof payload.message === "string" && payload.message.trim().length > 0
        ? payload.message
        : "Provider runtime error";
    case "session.exited":
      return null;
    default:
      return undefined;
  }
}

const dieOnMissingBindingInstanceId = (
  operation: string,
  payload: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly provider?: ProviderDriverKind | undefined;
  },
): ProviderInstanceId => {
  if (payload.providerInstanceId !== undefined) {
    return payload.providerInstanceId;
  }
  throw new Error(
    payload.provider
      ? `${operation}: provider instance id is required for provider '${payload.provider}'.`
      : `${operation}: provider instance id is required.`,
  );
};

const correlateRuntimeEventWithInstance = (
  source: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
  },
  event: ProviderRuntimeEvent,
): ProviderRuntimeEvent => {
  if (event.provider !== source.provider) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' is backed by driver '${source.provider}' but emitted driver '${event.provider}'.`,
    );
  }
  if (event.providerInstanceId !== undefined && event.providerInstanceId !== source.instanceId) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' emitted event for instance '${event.providerInstanceId}'.`,
    );
  }
  return { ...event, providerInstanceId: source.instanceId };
};

const makeProviderService = Effect.fn("makeProviderService")(function* (
  options?: ProviderServiceLiveOptions,
) {
  const eventLoggers = yield* ProviderEventLoggers;
  // Options-provided logger wins (test overrides); otherwise we take whatever
  // the `ProviderEventLoggers` tag exposes — `undefined` means "no canonical
  // log writer is attached", which downstream code already handles as a
  // no-op.
  const canonicalEventLogger = options?.canonicalEventLogger ?? eventLoggers.canonical;

  const registry = yield* ProviderAdapterRegistry;
  const directory = yield* ProviderSessionDirectory;
  const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();
  const journalQueue = options?.boundedJournalHandoff
    ? yield* Queue.bounded<ProviderRuntimeEvent>(
        Math.max(
          1,
          Math.min(
            PROVIDER_PIPELINE_POLICY.bridgeQueueMaxRecords,
            Math.floor(
              PROVIDER_PIPELINE_POLICY.bridgeQueueMaxBytes / ASSISTANT_COMPLETION_MAX_BYTES,
            ),
          ),
        ),
      )
    : undefined;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const runtimeOwnerStartedAt = yield* nowIso;
  const runtimeOwner = {
    runtimeOwnerId: randomUUID(),
    runtimeOwnerPid: process.pid,
    runtimeOwnerStartedAt,
  } satisfies Omit<ProviderRuntimeOwnerEvidence, "runtimeOwnerHeartbeatAt">;
  // The detached provider daemon and one or more web/backend processes can
  // share the same provider_session_runtime table. Persisting this process
  // incarnation lets startup reconciliation distinguish a live remote owner
  // from an old `running` row left by a crashed process. The owner id is
  // collision-resistant metadata only; it is never a transport credential.
  const runtimeOwnerHeartbeatWrittenAt = new Map<ThreadId, number>();
  const runtimeOwnerHeartbeatSemaphore = yield* Semaphore.make(1);

  const publishRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.succeed(event).pipe(
      Effect.tap((canonicalEvent) =>
        canonicalEventLogger
          ? canonicalEventLogger.write(canonicalEvent, canonicalEvent.threadId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("provider.runtime.canonical-log-write-failed", {
                  provider: canonicalEvent.provider,
                  providerInstanceId: canonicalEvent.providerInstanceId,
                  threadId: canonicalEvent.threadId,
                  turnId: canonicalEvent.turnId,
                  eventId: canonicalEvent.eventId,
                  eventType: canonicalEvent.type,
                  cause: Cause.pretty(cause),
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.tap((canonicalEvent) =>
        journalQueue
          ? Effect.asVoid(
              Queue.offer(
                journalQueue,
                isProviderAssistantCompletion(canonicalEvent) ||
                  isProviderAssistantTextDelta(canonicalEvent)
                  ? canonicalEvent
                  : compactProviderRuntimeEvent(compactTurnDiffEventForJournal(canonicalEvent))
                      .event,
              ),
            )
          : Effect.void,
      ),
      Effect.flatMap((canonicalEvent) => PubSub.publish(runtimeEventPubSub, canonicalEvent)),
      Effect.asVoid,
    );

  const emitRejectedResumeCursorRecoveryWarning = (input: {
    readonly provider: ProviderDriverKind;
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly operation: string;
  }) =>
    nowIso.pipe(
      Effect.flatMap((createdAt) =>
        publishRuntimeEvent({
          type: "runtime.warning",
          eventId: EventId.make(randomUUID()),
          provider: input.provider,
          providerInstanceId: input.providerInstanceId,
          threadId: input.threadId,
          createdAt,
          payload: {
            message: "Provider resume state was stale; starting a fresh session.",
            detail: {
              operation: input.operation,
              recovery: "fresh-session-after-rejected-resume-cursor",
              reason: rejectedResumeCursorRecoveryReason(input.provider),
              willRetry: true,
            },
          },
          providerRefs: {},
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.session.resume-cursor-recovery-warning-failed", {
          threadId: input.threadId,
          provider: input.provider,
          providerInstanceId: input.providerInstanceId,
          operation: input.operation,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const requireBindingInstanceId = (
    operation: string,
    payload: {
      readonly providerInstanceId?: ProviderInstanceId | undefined;
      readonly provider?: ProviderDriverKind | undefined;
    },
  ): Effect.Effect<ProviderInstanceId, ProviderValidationError> =>
    payload.providerInstanceId !== undefined
      ? Effect.succeed(payload.providerInstanceId)
      : Effect.fail(
          toValidationError(
            operation,
            payload.provider
              ? `Provider instance id is required for provider '${payload.provider}'.`
              : "Provider instance id is required.",
          ),
        );

  const upsertSessionBinding = (
    session: ProviderSession,
    threadId: ThreadId,
    extra?: {
      readonly modelSelection?: unknown;
      readonly lastRuntimeEvent?: string;
      readonly lastRuntimeEventAt?: string;
      readonly resumeCursor?: unknown | null;
    },
  ) =>
    Effect.gen(function* () {
      const providerInstanceId = yield* requireBindingInstanceId(
        "ProviderService.upsertSessionBinding",
        session,
      );
      const runtimeOwnerHeartbeatAt = yield* nowIso;
      yield* directory.upsert({
        threadId,
        provider: session.provider,
        providerInstanceId,
        runtimeMode: session.runtimeMode,
        status: toRuntimeStatus(session),
        ...(extra && "resumeCursor" in extra
          ? { resumeCursor: extra.resumeCursor }
          : session.resumeCursor !== undefined
            ? { resumeCursor: session.resumeCursor }
            : {}),
        runtimePayload: toRuntimePayloadFromSession(
          session,
          runtimeOwner,
          runtimeOwnerHeartbeatAt,
          extra,
        ),
      });
      runtimeOwnerHeartbeatWrittenAt.set(threadId, Date.parse(runtimeOwnerHeartbeatAt));
    });

  const upsertRunningTurnBinding = (input: {
    readonly threadId: ThreadId;
    readonly provider: ProviderDriverKind;
    readonly providerInstanceId: ProviderInstanceId;
    readonly turnId: TurnId;
    readonly resumeCursor?: unknown;
    readonly modelSelection?: unknown;
    readonly lastRuntimeEvent: "provider.sendTurn" | "provider.steerTurn";
  }) =>
    Effect.gen(function* () {
      const runtimeOwnerHeartbeatAt = yield* nowIso;
      yield* directory.upsert({
        threadId: input.threadId,
        provider: input.provider,
        providerInstanceId: input.providerInstanceId,
        status: "running",
        ...(input.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
        runtimePayload: {
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          activeTurnId: input.turnId,
          lastRuntimeEvent: input.lastRuntimeEvent,
          lastRuntimeEventAt: runtimeOwnerHeartbeatAt,
          ...makeProviderRuntimeOwnerPayload(runtimeOwner, runtimeOwnerHeartbeatAt),
        },
      });
      runtimeOwnerHeartbeatWrittenAt.set(input.threadId, Date.parse(runtimeOwnerHeartbeatAt));
    });

  const processRuntimeEvent = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const canonicalEvent = correlateRuntimeEventWithInstance(source, event);
      yield* persistRuntimeLifecycleEvent(canonicalEvent);
      yield* increment(providerRuntimeEventsTotal, {
        provider: canonicalEvent.provider,
        eventType: canonicalEvent.type,
      });
      const normalized =
        isProviderAssistantCompletion(canonicalEvent) ||
        isProviderAssistantTextDelta(canonicalEvent)
          ? compactProviderRuntimeEvent(canonicalEvent).event
          : canonicalEvent;
      if (
        isProviderAssistantCompletion(normalized) &&
        normalized.payload.assistantCompletion?.textStatus === "oversized"
      ) {
        yield* Effect.logWarning("provider assistant completion exceeds canonical handoff limit", {
          limitBytes: ASSISTANT_COMPLETION_MAX_BYTES,
        });
      }
      if (
        isProviderAssistantTextDelta(normalized) &&
        normalized.payload.deltaTextStatus === "oversized"
      ) {
        yield* Effect.logWarning("provider assistant text delta exceeds canonical handoff limit", {
          limitBytes: ASSISTANT_COMPLETION_MAX_BYTES,
        });
      }
      yield* publishRuntimeEvent(normalized);
    });

  const processRuntimeEventSafely = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    processRuntimeEvent(source, event).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("provider.runtime.event-fanout-failed", {
          sourceInstanceId: source.instanceId,
          sourceProvider: source.provider,
          provider: event.provider,
          providerInstanceId: event.providerInstanceId,
          threadId: event.threadId,
          turnId: event.turnId,
          eventId: event.eventId,
          eventType: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const persistRuntimeLifecycleEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> => {
    const status = runtimeStatusFromEvent(event);
    const providerInstanceId = event.providerInstanceId;
    if (status === undefined || providerInstanceId === undefined) {
      return Effect.void;
    }

    const activeTurnId = runtimeActiveTurnIdFromEvent(event);
    const lastError = runtimeLastErrorFromEvent(event);
    const terminalEvent =
      event.type === "session.exited" ||
      event.type === "turn.completed" ||
      event.type === "turn.aborted"
        ? { turnId: event.turnId }
        : undefined;
    const resumeCursor =
      event.payload && typeof event.payload === "object" && "resumeCursor" in event.payload
        ? (event.payload as { readonly resumeCursor?: unknown }).resumeCursor
        : undefined;
    return Effect.gen(function* () {
      const runtimeOwnerHeartbeatAt = yield* nowIso;
      const applied = yield* directory.upsert(
        {
          threadId: event.threadId,
          provider: event.provider,
          providerInstanceId,
          status,
          ...(resumeCursor !== undefined ? { resumeCursor } : {}),
          runtimePayload: {
            ...(activeTurnId !== undefined ? { activeTurnId } : {}),
            ...(lastError !== undefined ? { lastError } : {}),
            lastRuntimeEvent: event.type,
            lastRuntimeEventAt: event.createdAt,
            ...makeProviderRuntimeOwnerPayload(runtimeOwner, runtimeOwnerHeartbeatAt),
          },
        },
        terminalEvent,
      );
      if (applied === false) return;
      if (status === "running" && activeTurnId !== null && activeTurnId !== undefined) {
        runtimeOwnerHeartbeatWrittenAt.set(event.threadId, Date.parse(runtimeOwnerHeartbeatAt));
      } else {
        runtimeOwnerHeartbeatWrittenAt.delete(event.threadId);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.runtime.lifecycle-persist-failed", {
          threadId: event.threadId,
          provider: event.provider,
          providerInstanceId,
          eventType: event.type,
          cause,
        }),
      ),
    );
  };

  // `subscribedAdapters` is our source-of-truth for "which instance adapters
  // are currently wired into the runtime event bus". It both tracks the set
  // of live subscriptions (so `reconcileInstanceSubscriptions` can diff and
  // fork only the *new* or *rebuilt* ones) and serves as the dynamic adapter
  // list consumed by `stopStaleSessionsForThread`, `listSessions`, and
  // `runStopAll` — replacing the pre-Slice-D startup snapshot so hot-added
  // instances become visible to those call sites as soon as settings edits
  // land.
  const subscribedAdapters = yield* Ref.make(
    new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>(),
  );

  const getAdapterEntries = Ref.get(subscribedAdapters).pipe(
    Effect.map((map) => Array.from(map.entries())),
  );

  const runAdapterEventSubscription = (
    id: ProviderInstanceId,
    adapter: ProviderAdapterShape<ProviderAdapterError>,
  ) =>
    Effect.gen(function* () {
      let restartCount = 0;
      while (true) {
        const result = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          processRuntimeEventSafely(
            {
              instanceId: id,
              provider: adapter.provider,
            },
            event,
          ),
        ).pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause);
              }
              return Effect.succeed({
                kind: "failed" as const,
                cause: Cause.pretty(cause),
              });
            },
            onSuccess: () =>
              Effect.succeed({
                kind: "completed" as const,
              }),
          }),
        );

        const current = yield* Ref.get(subscribedAdapters);
        if (current.get(id) !== adapter) {
          yield* Effect.logDebug("provider.runtime.adapter-event-stream-retired", {
            providerInstanceId: id,
            provider: adapter.provider,
            reason: result.kind,
            restartCount,
          });
          return;
        }

        restartCount += 1;
        yield* Effect.logWarning("provider.runtime.adapter-event-stream-stopped", {
          providerInstanceId: id,
          provider: adapter.provider,
          reason: result.kind,
          restartCount,
          ...(result.kind === "failed" ? { cause: result.cause } : {}),
        });
        yield* Effect.sleep(PROVIDER_ADAPTER_EVENT_STREAM_RESTART_DELAY);
      }
    });

  // Rebuild the map of id → adapter from the registry and fork a new event
  // subscription for every instance that is either brand new or whose adapter
  // identity changed (indicating the underlying `ProviderInstance` was torn
  // down and rebuilt by `ProviderInstanceRegistry.reconcile`). Orphaned
  // fibers for removed/replaced instances exit on their own because their
  // adapter's `streamEvents` source terminates when the old scope closes.
  const reconcileInstanceSubscriptions = Effect.gen(function* () {
    const previous = yield* Ref.get(subscribedAdapters);
    const currentIds = yield* registry.listInstances();
    const next = new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>();
    for (const id of currentIds) {
      const adapterOption = yield* registry
        .getByInstance(id)
        .pipe(Effect.tapError(Effect.logWarning), Effect.option);
      if (Option.isNone(adapterOption)) continue;
      const adapter = adapterOption.value;
      next.set(id, adapter);
      if (previous.get(id) !== adapter) {
        yield* runAdapterEventSubscription(id, adapter).pipe(Effect.forkScoped);
      }
    }
    yield* Ref.set(subscribedAdapters, next);
  });

  const instanceChanges = yield* registry.subscribeChanges;
  yield* reconcileInstanceSubscriptions;
  yield* Stream.runForEach(
    Stream.fromSubscription(instanceChanges),
    () => reconcileInstanceSubscriptions,
  ).pipe(Effect.forkScoped);

  const recoverSessionForThread = Effect.fn("recoverSessionForThread")(function* (input: {
    readonly binding: ProviderRuntimeBinding;
    readonly operation: string;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  }) {
    const bindingInstanceId = yield* requireBindingInstanceId(input.operation, input.binding);
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "recover-session",
      "provider.kind": input.binding.provider,
      "provider.instance_id": bindingInstanceId,
      "provider.thread_id": input.binding.threadId,
    });
    return yield* Effect.gen(function* () {
      const adapter = yield* registry.getByInstance(bindingInstanceId);
      const hasResumeCursor =
        input.binding.resumeCursor !== null && input.binding.resumeCursor !== undefined;
      const hasActiveSession = yield* adapter.hasSession(input.binding.threadId);
      if (hasActiveSession) {
        const activeSessions = yield* adapter.listSessions();
        const existing = activeSessions.find(
          (session) => session.threadId === input.binding.threadId,
        );
        if (existing) {
          yield* upsertSessionBinding(
            { ...existing, providerInstanceId: bindingInstanceId },
            input.binding.threadId,
          );
          return { adapter, session: existing } as const;
        }
      }

      if (!hasResumeCursor) {
        return yield* toValidationError(
          input.operation,
          `Cannot recover thread '${input.binding.threadId}' because no provider resume state is persisted.`,
        );
      }

      const persistedCwd = readPersistedCwd(input.binding.runtimePayload);
      const persistedAdditionalDirectories = readPersistedAdditionalDirectories(
        input.binding.runtimePayload,
      );
      const persistedModelSelection = readPersistedModelSelection(input.binding.runtimePayload);

      const startInput = {
        threadId: input.binding.threadId,
        provider: input.binding.provider,
        providerInstanceId: bindingInstanceId,
        ...(persistedCwd ? { cwd: persistedCwd } : {}),
        ...(persistedAdditionalDirectories !== undefined
          ? { additionalDirectories: persistedAdditionalDirectories }
          : {}),
        ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
        ...(hasResumeCursor ? { resumeCursor: input.binding.resumeCursor } : {}),
        runtimeMode: input.binding.runtimeMode ?? "full-access",
        // Claude needs the first prompt's mode in query() options, including on resume.
        ...(adapter.provider === "claudeAgent" && input.interactionMode !== undefined
          ? { interactionMode: input.interactionMode }
          : {}),
      } satisfies ProviderSessionStartInput;
      const recoveredFromRejectedResumeCursor = yield* Ref.make(false);
      const resumed = yield* adapter.startSession(startInput).pipe(
        Effect.catch((error) => {
          if (
            !hasResumeCursor ||
            !isRejectedResumeCursorError({ provider: input.binding.provider, error })
          ) {
            return Effect.fail(error);
          }

          const { resumeCursor: _staleResumeCursor, ...freshStartInput } = startInput;
          return Ref.set(recoveredFromRejectedResumeCursor, true).pipe(
            Effect.andThen(
              emitRejectedResumeCursorRecoveryWarning({
                provider: input.binding.provider,
                providerInstanceId: bindingInstanceId,
                threadId: input.binding.threadId,
                operation: input.operation,
              }),
            ),
            Effect.andThen(
              Effect.logWarning("provider.session.resume-cursor-rejected", {
                threadId: input.binding.threadId,
                provider: input.binding.provider,
                providerInstanceId: bindingInstanceId,
                operation: input.operation,
                reason: rejectedResumeCursorRecoveryReason(input.binding.provider),
              }),
            ),
            Effect.andThen(adapter.startSession(freshStartInput)),
          );
        }),
      );
      if (resumed.provider !== adapter.provider) {
        return yield* toValidationError(
          input.operation,
          `Adapter/provider mismatch while recovering thread '${input.binding.threadId}'. Expected '${adapter.provider}', received '${resumed.provider}'.`,
        );
      }

      const usedRejectedResumeCursorRecovery = yield* Ref.get(recoveredFromRejectedResumeCursor);
      yield* upsertSessionBinding(
        { ...resumed, providerInstanceId: bindingInstanceId },
        input.binding.threadId,
        usedRejectedResumeCursorRecovery && resumed.resumeCursor === undefined
          ? { resumeCursor: null }
          : undefined,
      );
      return { adapter, session: resumed } as const;
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        attributes: providerMetricAttributes(input.binding.provider, {
          operation: "recover",
        }),
      }),
    );
  });

  const resolveRoutableSession = Effect.fn("resolveRoutableSession")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
    readonly allowRecovery: boolean;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  }) {
    const bindingOption = yield* directory.getBinding(input.threadId);
    const binding = Option.getOrUndefined(bindingOption);
    if (!binding) {
      return yield* toValidationError(
        input.operation,
        `Cannot route thread '${input.threadId}' because no persisted provider binding exists.`,
      );
    }
    const instanceId = yield* requireBindingInstanceId(input.operation, binding);
    const adapter = yield* registry.getByInstance(instanceId);

    const hasRequestedSession = yield* adapter.hasSession(input.threadId);
    if (hasRequestedSession) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        isActive: true,
      } as const;
    }

    if (!input.allowRecovery) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        isActive: false,
      } as const;
    }

    const recovered = yield* recoverSessionForThread({
      binding,
      operation: input.operation,
      interactionMode: input.interactionMode,
    });
    return {
      adapter: recovered.adapter,
      instanceId,
      threadId: input.threadId,
      isActive: true,
    } as const;
  });

  const stopStaleSessionsForThread = Effect.fn("stopStaleSessionsForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly currentInstanceId: ProviderInstanceId;
    readonly requireSuccess?: boolean;
  }) {
    const currentAdapters = yield* getAdapterEntries;
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        instanceId === input.currentInstanceId
          ? Effect.void
          : Effect.gen(function* () {
              const hasSession = yield* adapter.hasSession(input.threadId);
              if (!hasSession) {
                return;
              }

              const stop = adapter.stopSession(input.threadId);
              yield* input.requireSuccess
                ? stop
                : stop.pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("provider.session.stop-stale-failed", {
                        threadId: input.threadId,
                        provider: adapter.provider,
                        cause,
                      }),
                    ),
                  );
            }),
      { discard: true },
    );
  });

  const startSession: ProviderServiceShape["startSession"] = Effect.fn("startSession")(
    function* (threadId, rawInput) {
      const parsed = yield* decodeInputOrValidationError({
        operation: "ProviderService.startSession",
        schema: ProviderSessionStartInput,
        payload: rawInput,
      });

      const resolvedInstanceId = yield* requireBindingInstanceId(
        "ProviderService.startSession",
        parsed,
      );
      let metricProvider = parsed.provider ?? String(resolvedInstanceId);
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "start-session",
        "provider.instance_id": resolvedInstanceId,
        "provider.thread_id": threadId,
        "provider.runtime_mode": parsed.runtimeMode,
      });
      return yield* Effect.gen(function* () {
        const instanceInfo = yield* registry.getInstanceInfo(resolvedInstanceId);
        const resolvedProvider = instanceInfo.driverKind;
        metricProvider = resolvedProvider;
        getAgentBrowserBridge().revokeWhenThreadProviderChanges(threadId, resolvedInstanceId);
        if (parsed.provider !== undefined && parsed.provider !== resolvedProvider) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Provider instance '${resolvedInstanceId}' belongs to driver '${resolvedProvider}', not '${parsed.provider}'.`,
          );
        }
        const input = {
          ...parsed,
          threadId,
          provider: resolvedProvider,
        };
        if (!instanceInfo.enabled) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Provider instance '${resolvedInstanceId}' is disabled in Club Code settings.`,
          );
        }
        const persistedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        const effectiveResumeCursor =
          input.resumeCursor ??
          (persistedBinding?.providerInstanceId === resolvedInstanceId
            ? persistedBinding.resumeCursor
            : undefined);
        const effectiveCwd =
          input.cwd ??
          (persistedBinding?.providerInstanceId === resolvedInstanceId
            ? readPersistedCwd(persistedBinding.runtimePayload)
            : undefined);
        const effectiveAdditionalDirectories =
          input.additionalDirectories ??
          (persistedBinding?.providerInstanceId === resolvedInstanceId
            ? readPersistedAdditionalDirectories(persistedBinding.runtimePayload)
            : undefined);
        yield* Effect.annotateCurrentSpan({
          "provider.kind": resolvedProvider,
          "provider.resume_cursor.source":
            input.resumeCursor !== undefined
              ? "request"
              : effectiveResumeCursor !== undefined &&
                  persistedBinding?.providerInstanceId === resolvedInstanceId
                ? "persisted"
                : "none",
          "provider.resume_cursor.present": effectiveResumeCursor !== undefined,
          "provider.cwd.source":
            input.cwd !== undefined
              ? "request"
              : effectiveCwd !== undefined &&
                  persistedBinding?.providerInstanceId === resolvedInstanceId
                ? "persisted"
                : "none",
          "provider.cwd.effective": effectiveCwd ?? "",
          "provider.additional_directories.count": effectiveAdditionalDirectories?.length ?? 0,
        });
        const adapter = yield* registry.getByInstance(resolvedInstanceId);
        // A provider switch must retire the previously bound adapter before
        // the replacement adapter can emit session lifecycle events. Starting
        // the replacement first creates a split-brain window: its start event
        // persists the new binding while the old adapter still reports an
        // active session for the same thread. Concurrent list/goal operations
        // then either fail the binding invariant or route back to the old
        // provider. A failed replacement remains recoverable from the durable
        // prior binding/resume cursor.
        if (
          persistedBinding?.providerInstanceId !== undefined &&
          persistedBinding.providerInstanceId !== resolvedInstanceId
        ) {
          yield* stopStaleSessionsForThread({
            threadId,
            currentInstanceId: resolvedInstanceId,
            requireSuccess: true,
          });
        }
        const startInput = {
          ...input,
          providerInstanceId: resolvedInstanceId,
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(effectiveAdditionalDirectories !== undefined
            ? { additionalDirectories: effectiveAdditionalDirectories }
            : {}),
          ...(effectiveResumeCursor !== undefined ? { resumeCursor: effectiveResumeCursor } : {}),
        } satisfies ProviderSessionStartInput;
        const recoveredFromRejectedResumeCursor = yield* Ref.make(false);
        const session = yield* adapter.startSession(startInput).pipe(
          Effect.catch((error) => {
            if (
              effectiveResumeCursor === undefined ||
              !isRejectedResumeCursorError({ provider: resolvedProvider, error })
            ) {
              return Effect.fail(error);
            }

            const { resumeCursor: _staleResumeCursor, ...freshStartInput } = startInput;
            return Ref.set(recoveredFromRejectedResumeCursor, true).pipe(
              Effect.andThen(
                emitRejectedResumeCursorRecoveryWarning({
                  provider: resolvedProvider,
                  providerInstanceId: resolvedInstanceId,
                  threadId,
                  operation: "ProviderService.startSession",
                }),
              ),
              Effect.andThen(
                Effect.logWarning("provider.session.resume-cursor-rejected", {
                  threadId,
                  provider: resolvedProvider,
                  providerInstanceId: resolvedInstanceId,
                  operation: "ProviderService.startSession",
                  reason: rejectedResumeCursorRecoveryReason(resolvedProvider),
                }),
              ),
              Effect.andThen(adapter.startSession(freshStartInput)),
            );
          }),
        );

        if (session.provider !== adapter.provider) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Adapter/provider mismatch: requested '${adapter.provider}', received '${session.provider}'.`,
          );
        }
        const sessionWithInstance = {
          ...session,
          providerInstanceId: resolvedInstanceId,
          ...(effectiveAdditionalDirectories !== undefined
            ? { additionalDirectories: effectiveAdditionalDirectories }
            : {}),
        };

        // Also clean up any unbound stale adapter sessions that were not
        // represented by the durable binding (for example after recovery).
        yield* stopStaleSessionsForThread({ threadId, currentInstanceId: resolvedInstanceId });
        const usedRejectedResumeCursorRecovery = yield* Ref.get(recoveredFromRejectedResumeCursor);
        yield* upsertSessionBinding(sessionWithInstance, threadId, {
          modelSelection: input.modelSelection,
          ...(usedRejectedResumeCursorRecovery && sessionWithInstance.resumeCursor === undefined
            ? { resumeCursor: null }
            : {}),
        });

        return sessionWithInstance;
      }).pipe(
        withMetrics({
          counter: providerSessionsTotal,
          attributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "start",
            }),
        }),
      );
    },
  );

  const sendTurn: ProviderServiceShape["sendTurn"] = Effect.fn("sendTurn")(function* (rawInput) {
    const parsed = yield* decodeInputOrValidationError({
      operation: "ProviderService.sendTurn",
      schema: ProviderSendTurnInput,
      payload: rawInput,
    });

    const { paidApiManualSendInstanceId, ...turn } = parsed;
    const input = {
      ...turn,
      attachments: parsed.attachments ?? [],
    };
    if (!input.input && input.attachments.length === 0) {
      return yield* toValidationError(
        "ProviderService.sendTurn",
        "Either input text or at least one attachment is required",
      );
    }
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "send-turn",
      "provider.thread_id": input.threadId,
      "provider.interaction_mode": input.interactionMode,
      "provider.attachment_count": input.attachments.length,
    });
    let metricProvider = "unknown";
    let metricModel = input.modelSelection?.model;
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.sendTurn",
        allowRecovery: true,
        interactionMode: input.interactionMode,
      });
      metricProvider = routed.adapter.provider;
      metricModel = input.modelSelection?.model;
      if (
        routed.adapter.provider === GROK_API_DRIVER_KIND &&
        (paidApiManualSendInstanceId !== routed.instanceId ||
          input.modelSelection?.instanceId !== routed.instanceId)
      ) {
        return yield* new ProviderAdapterRequestError({
          provider: GROK_API_DRIVER_KIND,
          method: "sendTurn",
          detail: "Send a message manually to use the paid xAI API.",
        });
      }
      yield* Effect.annotateCurrentSpan({
        "provider.kind": routed.adapter.provider,
        ...(input.modelSelection?.model ? { "provider.model": input.modelSelection.model } : {}),
      });
      if (routed.adapter.capabilities.liveSteer === "supported") {
        // Projection state can lag the provider runtime during long streams or
        // reconnects. Ask the adapter for its live session before starting a
        // turn, and route additional input through its supported steer/queue
        // path whenever it still owns an active turn. This applies to Codex's
        // native steer RPC and Claude's non-interrupting SDK input queue.
        const activeSessions = yield* routed.adapter.listSessions();
        const activeSession = activeSessions.find((session) => session.threadId === input.threadId);
        if (activeSession?.status === "running" && activeSession.activeTurnId !== undefined) {
          const turn = yield* routed.adapter.steerTurn({
            threadId: input.threadId,
            expectedTurnId: activeSession.activeTurnId,
            ...(routed.adapter.provider === "claudeAgent" && input.interactionMode !== undefined
              ? { interactionMode: input.interactionMode }
              : {}),
            input: withTaskContinuityGuidance(input.input, routed.adapter.provider),
            ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
          });
          yield* upsertRunningTurnBinding({
            threadId: input.threadId,
            provider: routed.adapter.provider,
            providerInstanceId: routed.instanceId,
            turnId: turn.turnId,
            ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
            lastRuntimeEvent: "provider.steerTurn",
          });
          return turn;
        }
      }
      const turn = yield* routed.adapter.sendTurn({
        ...input,
        input: withTaskContinuityGuidance(input.input, routed.adapter.provider),
      });
      yield* upsertRunningTurnBinding({
        threadId: input.threadId,
        provider: routed.adapter.provider,
        providerInstanceId: routed.instanceId,
        turnId: turn.turnId,
        ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
        ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
        lastRuntimeEvent: "provider.sendTurn",
      });
      return turn;
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        timer: providerTurnDuration,
        attributes: () =>
          providerTurnMetricAttributes({
            provider: metricProvider,
            model: metricModel,
            extra: {
              operation: "send",
            },
          }),
      }),
    );
  });

  const steerTurn: ProviderServiceShape["steerTurn"] = Effect.fn("steerTurn")(function* (rawInput) {
    const parsed = yield* decodeInputOrValidationError({
      operation: "ProviderService.steerTurn",
      schema: ProviderSteerTurnInput,
      payload: rawInput,
    });

    const input = {
      ...parsed,
      attachments: parsed.attachments ?? [],
    };
    if (!input.input && input.attachments.length === 0) {
      return yield* toValidationError(
        "ProviderService.steerTurn",
        "Either input text or at least one attachment is required",
      );
    }
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "steer-turn",
      "provider.thread_id": input.threadId,
      "provider.expected_turn_id": input.expectedTurnId,
      "provider.attachment_count": input.attachments.length,
    });

    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.steerTurn",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      if (routed.adapter.capabilities.liveSteer !== "supported") {
        return yield* toValidationError(
          "ProviderService.steerTurn",
          `Provider '${routed.adapter.provider}' does not support live steering`,
        );
      }
      yield* Effect.annotateCurrentSpan({
        "provider.kind": routed.adapter.provider,
      });
      const turn = yield* routed.adapter.steerTurn({
        ...input,
        input: withTaskContinuityGuidance(input.input, routed.adapter.provider),
      });
      yield* upsertRunningTurnBinding({
        threadId: input.threadId,
        provider: routed.adapter.provider,
        providerInstanceId: routed.instanceId,
        turnId: turn.turnId,
        ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
        lastRuntimeEvent: "provider.steerTurn",
      });
      return turn;
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        timer: providerTurnDuration,
        attributes: () =>
          providerTurnMetricAttributes({
            provider: metricProvider,
            model: undefined,
            extra: {
              operation: "steer",
            },
          }),
      }),
    );
  });

  const interruptTurn: ProviderServiceShape["interruptTurn"] = Effect.fn("interruptTurn")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.interruptTurn",
        schema: ProviderInterruptTurnInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.interruptTurn",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "interrupt-turn",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.turn_id": input.turnId,
        });
        getAgentBrowserBridge().revokeForIdentity(
          { threadId: routed.threadId, providerInstanceId: routed.instanceId },
          "Grant revoked because the provider turn was interrupted.",
        );
        yield* routed.adapter.interruptTurn(routed.threadId, input.turnId);
      }).pipe(
        Effect.timeoutOrElse({
          duration: PROVIDER_INTERRUPT_DEADLINE,
          orElse: () =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: metricProvider,
                method: "turn/interrupt",
                detail: "Stop confirmation pending",
              }),
            ),
        }),
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "interrupt",
            }),
        }),
      );
    },
  );

  const respondToRequest: ProviderServiceShape["respondToRequest"] = Effect.fn("respondToRequest")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.respondToRequest",
        schema: ProviderRespondToRequestInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.respondToRequest",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "respond-to-request",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.request_id": input.requestId,
        });
        yield* routed.adapter.respondToRequest(routed.threadId, input.requestId, input.decision);
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "approval-response",
            }),
        }),
      );
    },
  );

  const respondToUserInput: ProviderServiceShape["respondToUserInput"] = Effect.fn(
    "respondToUserInput",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.respondToUserInput",
      schema: ProviderRespondToUserInputInput,
      payload: rawInput,
    });
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.respondToUserInput",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "respond-to-user-input",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.request_id": input.requestId,
      });
      yield* routed.adapter.respondToUserInput(routed.threadId, input.requestId, input.answers);
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "user-input-response",
          }),
      }),
    );
  });

  const stopSession: ProviderServiceShape["stopSession"] = Effect.fn("stopSession")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.stopSession",
        schema: ProviderStopSessionInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.stopSession",
          allowRecovery: false,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "stop-session",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
        });
        if (routed.isActive) {
          getAgentBrowserBridge().revokeForIdentity(
            { threadId: routed.threadId, providerInstanceId: routed.instanceId },
            "Grant revoked because the provider session stopped.",
          );
          yield* routed.adapter.stopSession(routed.threadId);
        }
        yield* directory.upsert({
          threadId: input.threadId,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
          },
        });
      }).pipe(
        withMetrics({
          counter: providerSessionsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "stop",
            }),
        }),
      );
    },
  );

  const restartProviderRuntime: ProviderServiceShape["restartProviderRuntime"] = Effect.fn(
    "restartProviderRuntime",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.restartProviderRuntime",
      schema: ProviderRuntimeRestartInput,
      payload: rawInput,
    });
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const instanceInfo = yield* registry.getInstanceInfo(input.instanceId);
      const adapter = yield* registry.getByInstance(input.instanceId);
      metricProvider = adapter.provider;
      const restartedAt = yield* nowIso;
      const activeSessions = yield* adapter.listSessions();
      const activeThreadIds = new Set(activeSessions.map((session) => session.threadId));
      getAgentBrowserBridge().revokeForProviderInstance(
        input.instanceId,
        "Grant revoked because the provider runtime restarted.",
      );

      yield* Effect.annotateCurrentSpan({
        "provider.operation": "restart-runtime",
        "provider.kind": adapter.provider,
        "provider.instance_id": input.instanceId,
        "provider.session_count": activeSessions.length,
      });

      // Persist a stopped boundary before asking the adapter to tear down its
      // process tree. This matches shutdown semantics: after the restart,
      // future user input must reopen Codex/Claude through `startSession`
      // using durable resume state, rather than steering a runtime Cafe no
      // longer owns.
      yield* Effect.forEach(activeSessions, (session) =>
        directory.upsert({
          threadId: session.threadId,
          provider: adapter.provider,
          providerInstanceId: input.instanceId,
          runtimeMode: session.runtimeMode,
          status: "stopped",
          ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
          runtimePayload: {
            cwd: session.cwd ?? null,
            additionalDirectories: session.additionalDirectories ?? [],
            model: session.model ?? null,
            activeTurnId: null,
            lastError: session.lastError ?? null,
            lastRuntimeEvent: "provider.runtime.restart",
            lastRuntimeEventAt: restartedAt,
          },
        }),
      ).pipe(Effect.asVoid);

      const bindings = yield* directory.listBindings().pipe(Effect.orElseSucceed(() => []));
      yield* Effect.forEach(bindings, (binding) => {
        const bindingInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.restartProviderRuntime",
          binding,
        );
        if (bindingInstanceId !== input.instanceId || activeThreadIds.has(binding.threadId)) {
          return Effect.void;
        }
        return directory.upsert({
          threadId: binding.threadId,
          provider: binding.provider,
          providerInstanceId: bindingInstanceId,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
            lastRuntimeEvent: "provider.runtime.restart",
            lastRuntimeEventAt: restartedAt,
          },
        });
      }).pipe(Effect.asVoid);

      yield* adapter.stopAll();

      return {
        instanceId: input.instanceId,
        provider: instanceInfo.driverKind,
        stoppedSessionCount: activeSessions.length,
      };
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "restart-runtime",
          }),
      }),
    );
  });

  const readAdapterSessions = Effect.gen(function* () {
    const currentAdapters = yield* getAdapterEntries;
    return yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
      adapter.listSessions().pipe(
        Effect.map((sessions) =>
          sessions.map((session) => ({
            ...session,
            providerInstanceId: instanceId,
          })),
        ),
      ),
    ).pipe(Effect.map((sessionsByProvider) => sessionsByProvider.flatMap((sessions) => sessions)));
  });

  const refreshBindingHeartbeat = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const current = Option.getOrUndefined(yield* directory.getBinding(threadId));
      if (
        current === undefined ||
        (current.status !== "running" && current.status !== "starting")
      ) {
        // The row moved on (stopped, errored, or was retired) after the adapter
        // snapshot selected it; a heartbeat must never resurrect it.
        runtimeOwnerHeartbeatWrittenAt.delete(threadId);
        return;
      }
      const runtimeOwnerHeartbeatAt = yield* nowIso;
      yield* directory.upsert({
        ...current,
        runtimePayload: {
          ...(isRecord(current.runtimePayload) ? current.runtimePayload : {}),
          ...makeProviderRuntimeOwnerPayload(runtimeOwner, runtimeOwnerHeartbeatAt),
        },
      });
      runtimeOwnerHeartbeatWrittenAt.set(threadId, Date.parse(runtimeOwnerHeartbeatAt));
    });

  const refreshRuntimeOwnerHeartbeats = (sessions: ReadonlyArray<ProviderSession>) =>
    runtimeOwnerHeartbeatSemaphore.withPermit(
      Effect.gen(function* () {
        const observedAtMs = yield* Clock.currentTimeMillis;
        const dueSessions = sessions.filter((session) => {
          // A running turn and an in-progress start are both work this process
          // owns; a start that outlives the heartbeat window must not present a
          // stale lease to restart recovery.
          const owned =
            session.status === "running"
              ? session.activeTurnId !== undefined
              : session.status === "connecting";
          if (!owned) {
            return false;
          }
          const lastWrittenAt = runtimeOwnerHeartbeatWrittenAt.get(session.threadId);
          return (
            lastWrittenAt === undefined ||
            observedAtMs - lastWrittenAt >= PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS
          );
        });

        // Heartbeats update one bounded runtime row per live turn. They never
        // append orchestration events, provider text, or credentials, and they
        // are serialized to avoid creating SQLite write contention under a
        // large set of long-running sessions. Each write re-reads its row inside
        // the permit and touches only the lease keys: the adapter snapshot that
        // selected the session is stale by now and must not overwrite a newer
        // lifecycle row (a `stopped` or `error` persisted meanwhile) with
        // `running`, a cleared error, or an old resume cursor.
        yield* Effect.forEach(
          dueSessions,
          (session) =>
            refreshBindingHeartbeat(session.threadId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("provider.runtime.owner-heartbeat-write-failed", {
                  threadId: session.threadId,
                  provider: session.provider,
                  providerInstanceId: session.providerInstanceId,
                  cause: Cause.pretty(cause),
                }),
              ),
            ),
          { concurrency: 1, discard: true },
        );
      }),
    );

  const listSessions: ProviderServiceShape["listSessions"] = Effect.fn("listSessions")(
    function* () {
      const activeSessions = yield* readAdapterSessions;
      // Only live adapter sessions can be returned below. Reading every
      // historical binding made this prompt-critical RPC scale with the full
      // lifetime of the database and amplified SQLite contention during heavy
      // multi-agent runs. Resolve bindings only for the active session set.
      const persistedBindings = yield* Effect.forEach(
        activeSessions,
        (session) =>
          directory
            .getBinding(session.threadId)
            .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
        { concurrency: 8 },
      );
      const bindingsByThreadId = new Map<ThreadId, ProviderRuntimeBinding>();
      for (const bindingOption of persistedBindings) {
        const binding = Option.getOrUndefined(bindingOption);
        if (binding) {
          bindingsByThreadId.set(binding.threadId, binding);
        }
      }

      const sessions: ProviderSession[] = [];
      for (const session of activeSessions) {
        const binding = bindingsByThreadId.get(session.threadId);
        if (!binding) {
          sessions.push(session);
          continue;
        }

        const overrides: {
          resumeCursor?: ProviderSession["resumeCursor"];
          runtimeMode?: ProviderSession["runtimeMode"];
          providerInstanceId?: ProviderSession["providerInstanceId"];
        } = {};
        overrides.providerInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.listSessions",
          binding,
        );
        if (binding.provider !== session.provider) {
          return yield* Effect.die(
            new Error(
              `ProviderService.listSessions: thread '${session.threadId}' is active on provider '${session.provider}' but persisted binding names provider '${binding.provider}'.`,
            ),
          );
        }
        if (overrides.providerInstanceId !== session.providerInstanceId) {
          return yield* Effect.die(
            new Error(
              `ProviderService.listSessions: thread '${session.threadId}' is active on provider instance '${session.providerInstanceId}' but persisted binding names '${overrides.providerInstanceId}'.`,
            ),
          );
        }
        if (session.resumeCursor === undefined && binding.resumeCursor !== undefined) {
          overrides.resumeCursor = binding.resumeCursor;
        }
        if (binding.runtimeMode !== undefined) {
          overrides.runtimeMode = binding.runtimeMode;
        }
        sessions.push(Object.assign({}, session, overrides));
      }
      // Heartbeats are written only by the scoped sweeper below. This RPC is on
      // the prompt-critical path and must stay a read: blocking it behind
      // serialized SQLite writes would recreate the contention it exists to avoid.
      return sessions;
    },
  );

  // This process owns its adapters directly, so an empty list is always a
  // truthful "no live sessions" answer rather than an unreachable runtime.
  const listSessionsInventory: ProviderServiceShape["listSessionsInventory"] = () =>
    listSessions().pipe(Effect.map((sessions) => ({ available: true, sessions })));

  yield* Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.millis(PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS));
      yield* Effect.gen(function* () {
        const sessions = yield* readAdapterSessions;
        yield* refreshRuntimeOwnerHeartbeats(sessions);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.runtime.owner-heartbeat-cycle-failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }
  }).pipe(Effect.forkScoped);

  const getCapabilities: ProviderServiceShape["getCapabilities"] = (instanceId) =>
    registry.getByInstance(instanceId).pipe(Effect.map((adapter) => adapter.capabilities));

  const codexThreadAttachments: NonNullable<ProviderServiceShape["codexThreadAttachments"]> =
    Effect.fn("codexThreadAttachments")(function* (rawInput) {
      const operation = "ProviderService.codexThreadAttachments";
      const input = yield* decodeInputOrValidationError({
        operation,
        schema: CodexThreadAttachmentsInput,
        payload: rawInput,
      });
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation,
        allowRecovery: false,
      });
      if (
        !routed.isActive ||
        routed.instanceId !== input.providerInstanceId ||
        routed.adapter.provider !== "codex" ||
        !routed.adapter.codexThreadAttachments
      ) {
        return yield* toValidationError(operation, "A matching live Codex session is required.");
      }
      const result = yield* routed.adapter.codexThreadAttachments(input);
      const current = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation,
        allowRecovery: false,
      });
      if (
        !current.isActive ||
        current.instanceId !== routed.instanceId ||
        current.adapter !== routed.adapter
      ) {
        return yield* toValidationError(operation, "The Codex session changed during the request.");
      }
      return result;
    });

  const getInstanceInfo: ProviderServiceShape["getInstanceInfo"] = (instanceId) =>
    registry.getInstanceInfo(instanceId);

  const codexExperimental: NonNullable<ProviderServiceShape["codexExperimental"]> = Effect.fn(
    "codexExperimental",
  )(function* (rawInput) {
    const operation = "ProviderService.codexExperimental";
    const input = yield* decodeInputOrValidationError({
      operation,
      schema: CodexExperimentalInput,
      payload: rawInput,
    });
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation,
      allowRecovery: false,
    });
    if (
      !routed.isActive ||
      routed.instanceId !== input.providerInstanceId ||
      routed.adapter.provider !== "codex" ||
      !routed.adapter.codexExperimental
    ) {
      return yield* toValidationError(operation, "A matching live Codex session is required.");
    }
    const result = yield* routed.adapter.codexExperimental(input);
    const current = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation,
      allowRecovery: false,
    });
    if (
      !current.isActive ||
      current.instanceId !== routed.instanceId ||
      current.adapter !== routed.adapter
    )
      return yield* toValidationError(operation, "The Codex session changed.");
    return result;
  });

  const requireGoalAdapter = Effect.fn("requireGoalAdapter")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
  }) {
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: input.operation,
      allowRecovery: true,
    });
    if (
      routed.adapter.capabilities.threadGoals !== "supported" ||
      routed.adapter.getGoal === undefined ||
      routed.adapter.setGoal === undefined ||
      routed.adapter.clearGoal === undefined
    ) {
      return yield* toValidationError(
        input.operation,
        `Provider '${routed.adapter.provider}' does not support durable thread goals`,
      );
    }
    return {
      ...routed,
      getGoal: routed.adapter.getGoal,
      setGoal: routed.adapter.setGoal,
      clearGoal: routed.adapter.clearGoal,
    };
  });

  const getGoal: NonNullable<ProviderServiceShape["getGoal"]> = Effect.fn("getGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.getGoal",
        schema: ProviderThreadGoalGetInput,
        payload: rawInput,
      });
      const routed = yield* requireGoalAdapter({
        threadId: input.threadId,
        operation: "ProviderService.getGoal",
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "get-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      return yield* routed.getGoal(input.threadId);
    },
  );

  const setGoal: NonNullable<ProviderServiceShape["setGoal"]> = Effect.fn("setGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.setGoal",
        schema: ProviderThreadGoalSetInput,
        payload: rawInput,
      });
      if (
        input.objective !== undefined &&
        input.objective !== null &&
        Array.from(input.objective).length > PROVIDER_THREAD_GOAL_MAX_OBJECTIVE_CODE_POINTS
      ) {
        return yield* toValidationError(
          "ProviderService.setGoal",
          `Goal objective exceeds ${PROVIDER_THREAD_GOAL_MAX_OBJECTIVE_CODE_POINTS} Unicode code points`,
        );
      }
      const routed = yield* requireGoalAdapter({
        threadId: input.threadId,
        operation: "ProviderService.setGoal",
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "set-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        // Goal objectives are user content and must not enter traces.
        "provider.goal.objective_present": input.objective !== undefined,
        "provider.goal.status": input.status ?? "unchanged",
        "provider.goal.token_budget": input.tokenBudget ?? "unchanged",
      });
      return yield* routed.setGoal(input);
    },
  );

  const clearGoal: NonNullable<ProviderServiceShape["clearGoal"]> = Effect.fn("clearGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.clearGoal",
        schema: ProviderThreadGoalClearInput,
        payload: rawInput,
      });
      const routed = yield* requireGoalAdapter({
        threadId: input.threadId,
        operation: "ProviderService.clearGoal",
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "clear-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      return yield* routed.clearGoal(input.threadId);
    },
  );

  const readThread: NonNullable<ProviderServiceShape["readThread"]> = Effect.fn("readThread")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.readThread",
        schema: ProviderReadThreadInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.readThread",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "read-thread",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
        });
        const snapshot = yield* routed.adapter.readThread(routed.threadId);
        return {
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          snapshot,
        };
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "read-thread",
            }),
        }),
      );
    },
  );

  const rollbackConversation: ProviderServiceShape["rollbackConversation"] = Effect.fn(
    "rollbackConversation",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.rollbackConversation",
      schema: ProviderRollbackConversationInput,
      payload: rawInput,
    });
    if (input.numTurns === 0) {
      return;
    }
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.rollbackConversation",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "rollback-conversation",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.rollback_turns": input.numTurns,
      });
      yield* routed.adapter.rollbackThread(routed.threadId, input.numTurns);
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "rollback",
          }),
      }),
    );
  });

  const runStopAll = Effect.fn("runStopAll")(function* () {
    getAgentBrowserBridge().revoke({ reason: "thread-changed" });
    const currentAdapters = yield* getAdapterEntries;
    const stopAllTimestamp = yield* nowIso;
    const activeSessions = yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
      adapter.listSessions().pipe(
        Effect.map((sessions) =>
          sessions.map((session) => ({
            ...session,
            providerInstanceId: instanceId,
          })),
        ),
      ),
    ).pipe(Effect.map((sessionsByAdapter) => sessionsByAdapter.flatMap((sessions) => sessions)));

    // Persist the stop boundary before asking adapters to tear down processes.
    // Finalizers can be interrupted by desktop shutdown, process death, or an
    // adapter-specific stop failure. Writing "stopped + no active turn" first
    // prevents the next backend from advertising a live steerable turn for a
    // Codex/Claude process Cafe no longer owns; the durable resume cursor still
    // lets the next user message reopen the provider thread in a fresh runtime.
    yield* Effect.forEach(activeSessions, (session) =>
      directory.upsert({
        threadId: session.threadId,
        provider: session.provider,
        providerInstanceId: session.providerInstanceId,
        runtimeMode: session.runtimeMode,
        status: "stopped",
        ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
        runtimePayload: {
          cwd: session.cwd ?? null,
          additionalDirectories: session.additionalDirectories ?? [],
          model: session.model ?? null,
          activeTurnId: null,
          lastError: session.lastError ?? null,
          lastRuntimeEvent: "provider.stopAll",
          lastRuntimeEventAt: stopAllTimestamp,
        },
      }),
    ).pipe(Effect.asVoid);
    const bindings = yield* directory.listBindings().pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(bindings, (binding) =>
      Effect.gen(function* () {
        const providerInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.stopAll",
          binding,
        );
        return yield* directory.upsert({
          threadId: binding.threadId,
          provider: binding.provider,
          providerInstanceId,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
            lastRuntimeEvent: "provider.stopAll",
            lastRuntimeEventAt: stopAllTimestamp,
          },
        });
      }),
    ).pipe(Effect.asVoid);
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        adapter.stopAll().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider.session.stop-all-failed", {
              provider: adapter.provider,
              providerInstanceId: instanceId,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  yield* Effect.addFinalizer(() =>
    runStopAll().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to stop provider service", { cause: Cause.pretty(cause) }),
      ),
      Effect.andThen(Effect.promise(() => closeAgentBrowserBridge())),
    ),
  );

  return {
    grantAgentBrowser: (input) => Effect.sync(() => getAgentBrowserBridge().grant(input)),
    revokeAgentBrowser: (input) => Effect.sync(() => getAgentBrowserBridge().revoke(input)),
    pollAgentBrowser: (input) => Effect.sync(() => getAgentBrowserBridge().poll(input)),
    completeAgentBrowser: (input) => Effect.sync(() => getAgentBrowserBridge().complete(input)),
    startSession,
    sendTurn,
    steerTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    restartProviderRuntime,
    listSessions,
    listSessionsInventory,
    getCapabilities,
    codexExperimental,
    codexThreadAttachments,
    getInstanceInfo,
    getGoal,
    setGoal,
    clearGoal,
    readThread,
    rollbackConversation,
    ...(journalQueue
      ? {
          subscribeCanonicalEvents: () =>
            Effect.succeed(Stream.fromEffectRepeat(Queue.take(journalQueue))),
        }
      : {}),
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (ProviderRuntimeIngestion, CheckpointReactor, etc.) each
    // independently receive all runtime events.
    get streamEvents(): ProviderServiceShape["streamEvents"] {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  } satisfies ProviderServiceShape;
});

export const ProviderServiceLive = Layer.effect(ProviderService, makeProviderService());

export function makeProviderServiceLive(options?: ProviderServiceLiveOptions) {
  return Layer.effect(ProviderService, makeProviderService(options));
}
