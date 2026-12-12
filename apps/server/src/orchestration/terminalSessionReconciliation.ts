import {
  CommandId,
  type OrchestrationCommand,
  type OrchestrationSession,
  type OrchestrationThread,
  type ProviderInstanceId,
  type ProviderRuntimeTurnCompletedEvent,
} from "@cafecode/contracts";

type ReconciliationCommand = Extract<
  OrchestrationCommand,
  { type: "thread.session.reconcile-terminal" }
>;
export const TERMINAL_OWNER_CHANGED = "The session changed before the provider terminal write.";

type ThreadTurn = Pick<OrchestrationThread, "id" | "session" | "latestTurn">;
type CurrentTurn = {
  readonly id: ThreadTurn["id"];
  readonly session:
    | (Omit<OrchestrationSession, "providerInstanceId"> & {
        readonly providerInstanceId?: ProviderInstanceId | null | undefined;
      })
    | null;
  readonly latestTurn:
    | (Pick<
        NonNullable<ThreadTurn["latestTurn"]>,
        "turnId" | "requestedAt" | "startedAt" | "completedAt"
      > & { readonly state: NonNullable<ThreadTurn["latestTurn"]>["state"] | "pending" })
    | null;
};

export function canReconcileTerminalSession(
  thread: CurrentTurn,
  command: ReconciliationCommand,
): boolean {
  const session = thread.session;
  const turn = thread.latestTurn;
  const completionTime = Date.parse(command.completedAt);
  return (
    session !== null &&
    turn !== null &&
    thread.id === command.threadId &&
    session.threadId === command.threadId &&
    session.status === "running" &&
    session.activeTurnId === command.turnId &&
    session.providerName === command.provider &&
    session.providerInstanceId === command.providerInstanceId &&
    session.updatedAt === command.expectedSessionUpdatedAt &&
    turn.turnId === command.turnId &&
    turn.state === "running" &&
    turn.completedAt === null &&
    completionTime >= Date.parse(turn.requestedAt) &&
    completionTime >= Date.parse(turn.startedAt ?? turn.requestedAt) &&
    completionTime >= Date.parse(session.updatedAt)
  );
}

/** The caller must verify the original event and confirm the provider is no longer running this turn. */
export function buildTerminalSessionReconciliationCommand(
  thread: ThreadTurn,
  event: ProviderRuntimeTurnCompletedEvent,
): ReconciliationCommand | null {
  if (
    event.type !== "turn.completed" ||
    event.turnId === undefined ||
    event.providerInstanceId === undefined ||
    event.compaction !== undefined ||
    event.providerRefs?.childProviderThreadId !== undefined ||
    thread.session === null
  ) {
    return null;
  }
  const state = {
    completed: "completed",
    failed: "error",
    interrupted: "interrupted",
    cancelled: "interrupted",
  } as const;
  const command: ReconciliationCommand = {
    type: "thread.session.reconcile-terminal",
    commandId: CommandId.make(
      `terminal-reconciliation:${JSON.stringify([event.providerInstanceId, event.threadId, event.eventId])}`,
    ),
    threadId: event.threadId,
    turnId: event.turnId,
    provider: event.provider,
    providerInstanceId: event.providerInstanceId,
    expectedSessionUpdatedAt: thread.session.updatedAt,
    completedAt: event.createdAt,
    state: state[event.payload.state],
  };
  return canReconcileTerminalSession(thread, command) ? command : null;
}
