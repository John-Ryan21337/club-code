import {
  AGENT_CONVERSATION_LABEL_LIMIT as MAX_NAME_LENGTH,
  type AgentConversationCursor,
  type AgentConversationEntry,
  type AgentConversationSummary,
  type GetThreadAgentConversationsResult,
} from "@cafecode/contracts";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronRightIcon, MessagesSquareIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { readEnvironmentApi } from "../../environmentApi";
import type { SidebarThreadSummary } from "../../types";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SidebarMenuSubItem } from "../ui/sidebar";

const ACTIVITY_LABELS: Record<AgentConversationEntry["kind"], string> = {
  reply: "Agent reply",
  progress: "Progress",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
};

type ParentThread = Pick<SidebarThreadSummary, "environmentId" | "id" | "projectId" | "session">;

export function useAgentConversations(thread: ParentThread, child?: AgentConversationSummary) {
  const query = useInfiniteQuery({
    queryKey: [
      "thread-agent-conversations",
      thread.environmentId,
      thread.projectId,
      thread.id,
      child?.provider ?? null,
      child?.id ?? null,
      child?.activityId ?? null,
    ],
    queryFn: async ({ pageParam }: { pageParam: AgentConversationCursor | null }) => {
      const api = readEnvironmentApi(thread.environmentId);
      if (!api) throw new Error("Connection unavailable");
      return api.orchestration.getThreadAgentConversations({
        projectId: thread.projectId,
        threadId: thread.id,
        ...(child
          ? { child: { id: child.id, provider: child.provider, activityId: child.activityId } }
          : {}),
        ...(pageParam ? { before: pageParam } : {}),
      });
    },
    initialPageParam: null,
    getNextPageParam: (result: GetThreadAgentConversationsResult) =>
      result.kind === "unavailable" ? null : result.nextBefore,
    retry: false,
    staleTime: 4_000,
    refetchInterval: (query) =>
      thread.session?.status === "running" && (query.state.data?.pages.length ?? 0) <= 1
        ? 5_000
        : false,
  });
  const { refetch } = query;
  useEffect(() => {
    void refetch();
  }, [thread.session?.status, refetch]);
  return query;
}

export function agentConversationKey(child: AgentConversationSummary): string {
  return child.provider + ":" + child.id;
}

function nameStorageKey(thread: ParentThread, child: AgentConversationSummary): string {
  const parent = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  return (
    "cafecode.agent-conversation-name." + JSON.stringify([parent, agentConversationKey(child)])
  );
}

export function readAgentConversationName(
  thread: ParentThread,
  child: AgentConversationSummary,
): string {
  try {
    const name = window.localStorage.getItem(nameStorageKey(thread, child))?.trim();
    return name?.slice(0, MAX_NAME_LENGTH) || child.label;
  } catch {
    return child.label;
  }
}

export function SidebarAgentConversations({ thread }: { thread: SidebarThreadSummary }) {
  const query = useAgentConversations(thread);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<AgentConversationSummary | null>(null);
  const listId = useId();
  const children = new Map<string, AgentConversationSummary>();
  for (const page of query.data?.pages ?? []) {
    if (page.kind !== "list") continue;
    for (const child of page.children) {
      if (!children.has(agentConversationKey(child)))
        children.set(agentConversationKey(child), child);
    }
  }
  const selectedChild = selected ? children.get(agentConversationKey(selected)) : undefined;

  if (children.size === 0 && !query.hasNextPage) return null;

  return (
    <SidebarMenuSubItem
      className="ml-4 min-w-0 border-l border-sidebar-border pl-2"
      data-thread-selection-safe
    >
      <button
        type="button"
        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-ring"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRightIcon className={expanded ? "size-3 rotate-90" : "size-3"} />
        <span>{children.size > 0 ? "Agent conversations" : "Find agent conversations"}</span>
      </button>
      <div id={listId} hidden={!expanded}>
        <ul className="ml-1">
          {Array.from(children.values()).map((child) => (
            <li key={agentConversationKey(child)}>
              <button
                type="button"
                className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-ring"
                onClick={() => setSelected(child)}
                title={readAgentConversationName(thread, child)}
              >
                <MessagesSquareIcon className="size-3 shrink-0" />
                <span className="truncate">{readAgentConversationName(thread, child)}</span>
              </button>
            </li>
          ))}
        </ul>
        {query.isFetchNextPageError && (
          <p className="px-1.5 text-xs">Could not load older agents.</p>
        )}
        {query.hasNextPage && (
          <Button
            variant="ghost"
            size="xs"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? "Loading…" : "Show older agents"}
          </Button>
        )}
      </div>
      {selectedChild && (
        <AgentConversationDialog
          key={agentConversationKey(selectedChild)}
          thread={thread}
          child={selectedChild}
          onClose={() => setSelected(null)}
        />
      )}
    </SidebarMenuSubItem>
  );
}

export function AgentConversationDialog({
  thread,
  child,
  onClose,
}: {
  thread: SidebarThreadSummary;
  child: AgentConversationSummary;
  onClose: () => void;
}) {
  const query = useAgentConversations(thread, child);
  const [name, setName] = useState(() => readAgentConversationName(thread, child));
  const [nameError, setNameError] = useState(false);
  const nameId = useId();
  const entries = (query.data?.pages ?? []).flatMap((page) =>
    page.kind === "detail" ? page.entries : [],
  );
  const unavailable = query.data?.pages[0]?.kind === "unavailable";

  function saveName() {
    try {
      const displayName = name.trim();
      const key = nameStorageKey(thread, child);
      if (displayName && displayName !== child.label) {
        window.localStorage.setItem(key, displayName);
      } else {
        window.localStorage.removeItem(key);
      }
      onClose();
    } catch {
      setNameError(true);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{readAgentConversationName(thread, child)}</DialogTitle>
          <DialogDescription>
            {child.provider === "codex" ? "Codex" : "Claude"} agent in {thread.title}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {query.isPending && <p role="status">Loading agent activity…</p>}
          {unavailable && <p role="status">This agent conversation is unavailable.</p>}
          {query.isError && (
            <div className="flex items-center gap-2">
              <p role="status">Could not load agent activity.</p>
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
                Retry
              </Button>
            </div>
          )}
          {query.isSuccess && !unavailable && entries.length === 0 && (
            <p className="text-sm text-muted-foreground">No agent activity recorded yet.</p>
          )}
          {entries.length > 0 && (
            <ol className="space-y-4">
              {entries.toReversed().map((entry) => (
                <li key={entry.id} className="rounded-md border border-border p-3">
                  <div className="text-xs font-medium text-muted-foreground">
                    {ACTIVITY_LABELS[entry.kind]}
                  </div>
                  {entry.text && (
                    <p className="mt-1 text-sm whitespace-pre-wrap break-words">{entry.text}</p>
                  )}
                </li>
              ))}
            </ol>
          )}
          {query.hasNextPage && (
            <Button
              className="mt-3"
              variant="outline"
              size="sm"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage ? "Loading…" : "Show older activity"}
            </Button>
          )}
        </DialogPanel>
        <DialogFooter>
          <form
            className="flex w-full flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              saveName();
            }}
          >
            <label htmlFor={nameId} className="text-sm">
              Display name
            </label>
            <Input
              id={nameId}
              className="min-w-32 flex-1"
              value={name}
              maxLength={MAX_NAME_LENGTH}
              onChange={(event) => {
                setName(event.target.value);
                setNameError(false);
              }}
            />
            <Button type="button" variant="ghost" onClick={() => setName(child.label)}>
              Reset name
            </Button>
            <Button type="submit">Save name</Button>
            {nameError && (
              <p className="w-full text-sm text-destructive" role="alert">
                Could not save the name.
              </p>
            )}
          </form>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
