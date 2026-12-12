/**
 * ProviderService - Service interface for provider sessions, turns, and checkpoints.
 *
 * Acts as the cross-provider facade used by transports (WebSocket/RPC). It
 * resolves provider adapters through `ProviderAdapterRegistry`, routes
 * session-scoped calls via `ProviderSessionDirectory`, and exposes one unified
 * provider event stream to callers.
 *
 * Uses Effect `Context.Service` for dependency injection and returns typed
 * domain errors for validation, session, codex, and checkpoint workflows.
 *
 * @module ProviderService
 */
import type * as Scope from "effect/Scope";
import type {
  CodexExperimentalInput,
  CodexExperimentalResult,
  CodexThreadAttachmentsInput,
  CodexThreadAttachmentsResult,
  AgentBrowserCompleteInput,
  AgentBrowserCompleteResult,
  AgentBrowserGrantInput,
  AgentBrowserGrantState,
  AgentBrowserPollResult,
  AgentBrowserRevokeInput,
  AgentBrowserSessionContext,
  ProviderDriverKind,
  ProviderInterruptTurnInput,
  ProviderInstanceId,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderThreadGoal,
  ProviderThreadGoalClearInput,
  ProviderThreadGoalClearResult,
  ProviderThreadGoalGetInput,
  ProviderThreadGoalSetInput,
  ServerProviderRuntimeRestartInput,
  ProviderSteerTurnInput,
  ProviderStopSessionInput,
  ThreadId,
  ProviderTurnSteerResult,
  ProviderTurnStartResult,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { ProviderServiceError } from "../Errors.ts";
import type { ProviderAdapterCapabilities, ProviderThreadSnapshot } from "./ProviderAdapter.ts";
import type { ProviderInstanceRoutingInfo } from "./ProviderAdapterRegistry.ts";

export interface ProviderThreadReadResult {
  readonly provider: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly snapshot: ProviderThreadSnapshot;
}

/**
 * ProviderServiceShape - Service API for provider session and turn orchestration.
 */
export interface ProviderServiceShape {
  /** The daemon bridge coalesces loss reports until the projection monitor takes them. */
  readonly persistentRuntimeJournal?: boolean;
  readonly codexExperimental?: (
    input: CodexExperimentalInput,
  ) => Effect.Effect<CodexExperimentalResult, ProviderServiceError>;
  readonly codexThreadAttachments?: (
    input: CodexThreadAttachmentsInput,
  ) => Effect.Effect<CodexThreadAttachmentsResult, ProviderServiceError>;
  /** Process-local agent browser grant and request broker controls. */
  readonly grantAgentBrowser?: (
    input: AgentBrowserGrantInput,
  ) => Effect.Effect<AgentBrowserGrantState, ProviderServiceError>;
  readonly revokeAgentBrowser?: (
    input: AgentBrowserRevokeInput,
  ) => Effect.Effect<AgentBrowserGrantState, ProviderServiceError>;
  readonly pollAgentBrowser?: (
    input: AgentBrowserSessionContext,
  ) => Effect.Effect<AgentBrowserPollResult, ProviderServiceError>;
  readonly completeAgentBrowser?: (
    input: AgentBrowserCompleteInput,
  ) => Effect.Effect<AgentBrowserCompleteResult, ProviderServiceError>;

  /**
   * Start a provider session.
   */
  readonly startSession: (
    threadId: ThreadId,
    input: ProviderSessionStartInput,
  ) => Effect.Effect<ProviderSession, ProviderServiceError>;

  /**
   * Send a provider turn.
   */
  readonly sendTurn: (
    input: ProviderSendTurnInput,
  ) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;

  /**
   * Steer a currently running provider turn.
   */
  readonly steerTurn: (
    input: ProviderSteerTurnInput,
  ) => Effect.Effect<ProviderTurnSteerResult, ProviderServiceError>;

  /**
   * Interrupt a running provider turn.
   */
  readonly interruptTurn: (
    input: ProviderInterruptTurnInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Respond to a provider approval request.
   */
  readonly respondToRequest: (
    input: ProviderRespondToRequestInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Respond to a provider structured user-input request.
   */
  readonly respondToUserInput: (
    input: ProviderRespondToUserInputInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Stop a provider session.
   */
  readonly stopSession: (
    input: ProviderStopSessionInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Stop all live sessions owned by one configured provider instance.
   *
   * This intentionally does not start a replacement session immediately:
   * future user intent should reopen Codex/Claude with the persisted resume
   * cursor through the normal `startSession` path, so the renderer does not
   * infer lifecycle truth from a raw process restart.
   */
  readonly restartProviderRuntime: (input: ServerProviderRuntimeRestartInput) => Effect.Effect<
    {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderSession["provider"];
      readonly stoppedSessionCount: number;
    },
    ProviderServiceError
  >;

  /**
   * List active provider sessions.
   *
   * Aggregates runtime session lists from all registered adapters.
   */
  readonly listSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  /**
   * List active provider sessions together with an explicit availability flag.
   *
   * `listSessions` collapses "the runtime reports no sessions" and "the runtime
   * could not be reached" into the same empty array. Reconcilers must not treat
   * an unreachable provider daemon as proof that every session stopped, so this
   * variant reports `available: false` when the inventory could not be read.
   * The local layer always owns its adapters, so it always reports `true`.
   */
  readonly listSessionsInventory: () => Effect.Effect<
    { readonly available: boolean; readonly sessions: ReadonlyArray<ProviderSession> },
    never
  >;

  /**
   * Read capabilities for the adapter bound to a configured provider instance.
   */
  readonly getCapabilities: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAdapterCapabilities, ProviderServiceError>;

  readonly getInstanceInfo: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderInstanceRoutingInfo, ProviderServiceError>;

  /**
   * Read a provider-owned durable goal for a Cafe thread.
   */
  readonly getGoal?: (
    input: ProviderThreadGoalGetInput,
  ) => Effect.Effect<ProviderThreadGoal | null, ProviderServiceError>;

  /**
   * Create or update a provider-owned durable goal.
   */
  readonly setGoal?: (
    input: ProviderThreadGoalSetInput,
  ) => Effect.Effect<ProviderThreadGoal, ProviderServiceError>;

  /**
   * Clear a provider-owned durable goal.
   */
  readonly clearGoal?: (
    input: ProviderThreadGoalClearInput,
  ) => Effect.Effect<ProviderThreadGoalClearResult, ProviderServiceError>;

  /**
   * Read provider-owned thread history for the selected Cafe thread.
   *
   * The call routes through the configured provider adapter, so Codex/OpenAI
   * history reads use Codex app-server `thread/read` and provider account/home
   * checks remain inside the adapter layer.
   */
  readonly readThread?: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<ProviderThreadReadResult, ProviderServiceError>;

  /**
   * Roll back provider conversation state by a number of turns.
   */
  readonly rollbackConversation: (input: {
    readonly threadId: ThreadId;
    readonly numTurns: number;
  }) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Canonical provider runtime event stream.
   *
   * Fan-out is owned by ProviderService (not by a standalone event-bus service).
   */
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;

  /** Acquire the canonical consumer before remote replay starts. Ancillary
   * observers must use streamEvents; only ingestion or the durable journal
   * owns this activation boundary. Local adapters do not need a replay gate. */
  readonly subscribeCanonicalEvents?: () => Effect.Effect<
    Stream.Stream<ProviderRuntimeEvent>,
    never,
    Scope.Scope
  >;
}

/**
 * ProviderService - Service tag for provider orchestration.
 */
export class ProviderService extends Context.Service<ProviderService, ProviderServiceShape>()(
  "cafecode/provider/Services/ProviderService",
) {}
