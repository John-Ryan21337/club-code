import type {
  AgentConversationSummary,
  TurnId,
  WorkflowProjectionSnapshot,
} from "@cafecode/contracts";
import { BotIcon, MessagesSquareIcon } from "lucide-react";
import { useState } from "react";

import type { SidebarThreadSummary } from "../../types";
import {
  AgentConversationDialog,
  agentConversationKey,
  readAgentConversationName,
  useAgentConversations,
} from "../sidebar/SidebarAgentConversations";
import { Button } from "../ui/button";
import { childStatusLabels } from "./atriumWork";

export function AtriumChildAgents({
  thread,
  turnId,
  workflow,
}: {
  thread: SidebarThreadSummary;
  turnId: TurnId;
  workflow: WorkflowProjectionSnapshot;
}) {
  const query = useAgentConversations(thread);
  const [selected, setSelected] = useState<AgentConversationSummary | null>(null);
  const children = new Map<string, AgentConversationSummary>();
  for (const page of query.data?.pages ?? []) {
    if (page.kind !== "list") continue;
    for (const child of page.children) {
      if (child.turnId !== turnId) continue;
      const nodeId = `${child.provider === "codex" ? "agent" : "task"}:${child.id}`;
      if (!children.has(nodeId)) children.set(nodeId, child);
    }
  }

  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const nodeIds = [...new Set([...nodeById.keys(), ...children.keys()])];
  return (
    <>
      {nodeIds.length > 0 ? (
        <ul className="mt-2 grid gap-2">
          {nodeIds.map((id, index) => {
            const child = children.get(id);
            const node = nodeById.get(id);
            const name = child
              ? readAgentConversationName(thread, child)
              : (node?.name ?? `Child agent ${index + 1}`);
            const work = workflow.recentActivities
              .filter((activity) => activity.nodeId === id)
              .slice(0, 5);
            return (
              <li key={id}>
                <details className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs">
                  <summary className="cursor-pointer break-words font-medium">
                    <BotIcon className="mx-1 inline size-3.5 text-muted-foreground" aria-hidden />
                    {name} · {node ? childStatusLabels[node.status] : "Status unavailable"}
                  </summary>
                  {work.length > 0 ? (
                    <ul className="mt-2 grid gap-1 pl-4 text-muted-foreground">
                      {work.map((activity) => (
                        <li className="break-words" key={activity.id}>
                          {activity.summary.slice(0, 200)}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {child ? (
                    <Button
                      className="mt-2"
                      size="xs"
                      variant="outline"
                      onClick={() => setSelected(child)}
                    >
                      <MessagesSquareIcon aria-hidden /> Open conversation
                    </Button>
                  ) : null}
                </details>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          {query.isPending
            ? "Loading child agents…"
            : query.isError || query.data?.pages[0]?.kind === "unavailable"
              ? "Child agent history is unavailable."
              : "No child agents reported for this turn."}
        </p>
      )}
      {query.hasNextPage ? (
        <Button
          className="mt-2"
          variant="ghost"
          size="xs"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? "Loading…" : "Show more agents"}
        </Button>
      ) : null}
      {selected ? (
        <AgentConversationDialog
          key={agentConversationKey(selected)}
          thread={thread}
          child={selected}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}
