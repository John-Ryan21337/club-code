import type {
  OrchestrationThreadActivity,
  ProjectId,
  WorkflowAgentStatus,
} from "@cafecode/contracts";
import { deriveWorkflowProjection } from "../../workflowProjection";
import type { SidebarThreadSummary } from "../../types";

export function atriumThreadStatus(thread: SidebarThreadSummary) {
  if (thread.hasPendingApprovals) return "Approval needed";
  if (thread.hasPendingUserInput) return "Input needed";
  if (thread.session?.orchestrationStatus === "starting") return "Starting";
  switch (thread.latestTurn?.state) {
    case "running":
      return "Running";
    case "completed":
      return "Complete";
    case "interrupted":
      return "Stopped";
    case "error":
      return "Failed";
    default:
      return "Idle";
  }
}

export function atriumThreads(
  threads: readonly SidebarThreadSummary[],
  projectIds: ReadonlySet<ProjectId>,
  selectedProjectId: ProjectId | null,
) {
  const priority = (thread: SidebarThreadSummary) => {
    const status = atriumThreadStatus(thread);
    if (status === "Approval needed" || status === "Input needed") return 0;
    if (status === "Running" || status === "Starting") return 1;
    return 2;
  };
  return threads
    .filter(
      (thread) =>
        !thread.archivedAt &&
        projectIds.has(thread.projectId) &&
        (selectedProjectId === null || thread.projectId === selectedProjectId),
    )
    .toSorted(
      (a, b) =>
        priority(a) - priority(b) ||
        (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt) ||
        a.id.localeCompare(b.id),
    );
}

export const childStatusLabels: Record<WorkflowAgentStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  idle: "Idle",
  completed: "Complete",
  failed: "Failed",
  interrupted: "Stopped",
  unknown: "Unknown",
};

export function deriveAtriumWork(
  thread: SidebarThreadSummary,
  activities: readonly OrchestrationThreadActivity[],
) {
  const turnId = thread.latestTurn?.turnId;
  const turnActivities = turnId ? activities.filter((activity) => activity.turnId === turnId) : [];
  const workflow = deriveWorkflowProjection({
    activities: turnActivities,
    providerName: thread.session?.provider ?? null,
  });
  const currentWork = turnActivities
    .filter(
      (activity) =>
        activity.kind.startsWith("tool.") ||
        activity.kind.startsWith("task.") ||
        activity.kind.startsWith("plan."),
    )
    .slice(-8)
    .toReversed();
  return { workflow, currentWork };
}
