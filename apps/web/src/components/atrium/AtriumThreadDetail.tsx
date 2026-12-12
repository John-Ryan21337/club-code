import { ArrowUpRightIcon, BotIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import type { OrchestrationThreadActivity, TurnId } from "@cafecode/contracts";

import type { EnvironmentConnection } from "../../environments/runtime/connection";
import {
  deriveLatestContextWindowSnapshot,
  formatContextWindowTokens,
} from "../../lib/contextWindow";
import { selectEnvironmentState, useStore } from "../../store";
import type { SidebarThreadSummary } from "../../types";
import { Button } from "../ui/button";
import { atriumThreadStatus, childStatusLabels, deriveAtriumWork } from "./atriumWork";
import { useAtriumResource } from "./useAtriumResource";

const EMPTY_ACTIVITIES: readonly OrchestrationThreadActivity[] = [];
const WORK_PAGE_SIZE = 32;

export function AtriumThreadDetail({
  thread,
  turnId,
  connection,
  onOpenThread,
}: {
  thread: SidebarThreadSummary;
  turnId: TurnId | null;
  connection: EnvironmentConnection;
  onOpenThread: () => void;
}) {
  const activityIds = useStore(
    (state) => selectEnvironmentState(state, thread.environmentId).activityIdsByThreadId[thread.id],
  );
  const activityById = useStore(
    (state) => selectEnvironmentState(state, thread.environmentId).activityByThreadId[thread.id],
  );
  const loadRecentWork = useCallback(
    async (signal: AbortSignal) => {
      if (!turnId) return EMPTY_ACTIVITIES;
      const scope = { threadId: thread.id, turnId };
      const readPage = connection.client.orchestration.getThreadTurnActivityPage;
      const first = await readPage({ ...scope, offset: 0, limit: 1 });
      if (first.totalCount <= 1) return first.activities;
      signal.throwIfAborted();
      const offset = Math.max(0, first.totalCount - WORK_PAGE_SIZE);
      return (await readPage({ ...scope, offset, limit: WORK_PAGE_SIZE })).activities;
    },
    [connection, thread.id, turnId],
  );
  const recentWork = useAtriumResource(loadRecentWork, 15_000);
  const { workflow, currentWork, context } = useMemo(() => {
    const loaded = activityIds?.flatMap((id) => activityById?.[id] ?? []) ?? EMPTY_ACTIVITIES;
    const byId = new Map((recentWork.data ?? EMPTY_ACTIVITIES).map((item) => [item.id, item]));
    for (const activity of loaded) {
      if (activity.turnId === turnId) byId.set(activity.id, activity);
    }
    const activities = Array.from(byId.values()).toSorted((a, b) => {
      if (a.sequence !== undefined && b.sequence !== undefined) return a.sequence - b.sequence;
      return a.createdAt.localeCompare(b.createdAt);
    });
    return {
      ...deriveAtriumWork(thread, activities),
      context: deriveLatestContextWindowSnapshot(activities),
    };
  }, [activityById, activityIds, recentWork.data, thread, turnId]);

  return (
    <section
      className="min-w-0 rounded-xl border border-border bg-card p-4"
      aria-label="Thread details"
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="break-words font-semibold">{thread.title}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{atriumThreadStatus(thread)}</p>
        </div>
        <Button variant="outline" size="sm" onClick={onOpenThread}>
          Open thread <ArrowUpRightIcon aria-hidden />
        </Button>
      </header>
      {context ? (
        <p className="mt-4 text-xs text-muted-foreground">
          <span className="font-medium text-foreground tabular-nums">
            {formatContextWindowTokens(context.usedTokens)}
          </span>
          {context.maxTokens ? ` / ${formatContextWindowTokens(context.maxTokens)}` : ""} context
          tokens
        </p>
      ) : null}
      <div className="mt-4 border-t border-border/70 pt-3">
        <h4 className="text-sm font-medium">Child agents</h4>
        {workflow.nodes.length > 0 ? (
          <ul className="mt-2 grid gap-2">
            {workflow.nodes.map((node, index) => (
              <li key={node.id}>
                <details className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs">
                  <summary className="cursor-pointer break-words font-medium">
                    <BotIcon className="mx-1 inline size-3.5 text-muted-foreground" aria-hidden />
                    {node.name ?? `Child agent ${index + 1}`} · {childStatusLabels[node.status]}
                  </summary>
                  <ul className="mt-2 grid gap-1 pl-4 text-muted-foreground">
                    {workflow.recentActivities
                      .filter((activity) => activity.nodeId === node.id)
                      .slice(0, 5)
                      .map((activity) => (
                        <li className="break-words" key={activity.id}>
                          {activity.summary.slice(0, 200)}
                        </li>
                      ))}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">
            No child agents reported for this turn.
          </p>
        )}
      </div>
      <section className="mt-4 border-t border-border/70 pt-3" aria-label="Recent work">
        <h4 className="text-sm font-medium">Recent work</h4>
        {currentWork.length > 0 ? (
          <ul className="mt-2 grid gap-1.5 text-xs text-muted-foreground">
            {currentWork.map((activity) => (
              <li key={activity.id} className="flex items-baseline justify-between gap-2">
                <span className="min-w-0 break-words">{activity.summary.slice(0, 200)}</span>
                <time dateTime={activity.createdAt} className="shrink-0 tabular-nums">
                  {new Date(activity.createdAt).toLocaleTimeString([], {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">
            {recentWork.failed
              ? "Work is unavailable."
              : turnId && !recentWork.data
                ? "Loading work…"
                : "No work reported for this turn."}
          </p>
        )}
      </section>
    </section>
  );
}
