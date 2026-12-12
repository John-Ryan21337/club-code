import type { EnvironmentId, ProjectId, ThreadId } from "@cafecode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ActivityIcon, ChevronRightIcon, CirclePauseIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import type { EnvironmentConnection } from "../../environments/runtime/connection";
import {
  listEnvironmentConnections,
  subscribeEnvironmentConnections,
} from "../../environments/runtime/service";
import { filterProjectsForMeetingPrivacy } from "../../meetingPrivacy";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { selectEnvironmentState, useStore } from "../../store";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { atriumThreads, atriumThreadStatus } from "./atriumWork";
import { AtriumThreadDetail } from "./AtriumThreadDetail";
import { AtriumUsage } from "./AtriumUsage";

const PAGE_SIZE = 10;
const SELECT_CLASS =
  "h-8 min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring";

function AtriumBoard({
  connection,
  onClose,
}: {
  connection: EnvironmentConnection;
  onClose: () => void;
}) {
  const { environmentId } = connection;
  const navigate = useNavigate();
  const projectById = useStore((state) => selectEnvironmentState(state, environmentId).projectById);
  const threadsById = useStore(
    (state) => selectEnvironmentState(state, environmentId).sidebarThreadSummaryById,
  );
  const bootstrapped = useStore(
    (state) => selectEnvironmentState(state, environmentId).bootstrapComplete,
  );
  const privacyEnabled = useUiStateStore((state) => state.meetingPrivacyEnabled);
  const hiddenProjectKeys = useUiStateStore((state) => state.meetingPrivacyHiddenProjectKeys);
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [threadId, setThreadId] = useState<ThreadId | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const projects = useMemo(
    () =>
      filterProjectsForMeetingPrivacy(Object.values(projectById), {
        enabled: privacyEnabled,
        hiddenProjectKeys,
      }).toSorted((a, b) => a.name.localeCompare(b.name)),
    [hiddenProjectKeys, privacyEnabled, projectById],
  );
  const projectIds = useMemo(() => new Set(projects.map((project) => project.id)), [projects]);
  const scopedProjectId = projectId && projectIds.has(projectId) ? projectId : null;
  const threads = useMemo(
    () => atriumThreads(Object.values(threadsById), projectIds, scopedProjectId),
    [projectIds, scopedProjectId, threadsById],
  );
  const lastPage = Math.max(0, Math.ceil(threads.length / PAGE_SIZE) - 1);
  const page = Math.min(pageIndex, lastPage);
  const visibleThreads = threads.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const selected = threads.find((thread) => thread.id === threadId);
  const running = threads.filter((thread) => {
    const status = atriumThreadStatus(thread);
    return status === "Running" || status === "Starting";
  }).length;
  const waiting = threads.filter(
    (thread) => thread.hasPendingApprovals || thread.hasPendingUserInput,
  ).length;

  return (
    <div className="min-h-0 overflow-y-auto px-4 pb-4 sm:px-6 sm:pb-6">
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-[1fr_1fr_2fr]">
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            <ActivityIcon className="size-4" aria-hidden /> Active threads
          </span>
          <strong className="mt-1 block text-xl font-semibold tabular-nums">
            {bootstrapped ? running : "—"}
          </strong>
        </div>
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            <CirclePauseIcon className="size-4" aria-hidden /> Needs attention
          </span>
          <strong className="mt-1 block text-xl font-semibold tabular-nums">
            {bootstrapped ? waiting : "—"}
          </strong>
        </div>
        <label className="col-span-2 flex min-w-0 flex-col justify-center gap-1.5 rounded-xl border border-border bg-card px-4 py-3 text-sm font-medium sm:col-span-1">
          Project
          <select
            aria-label="Project"
            className={SELECT_CLASS}
            value={scopedProjectId ?? ""}
            onChange={(event) => {
              setProjectId(
                projects.find((project) => project.id === event.currentTarget.value)?.id ?? null,
              );
              setThreadId(null);
              setPageIndex(0);
            }}
          >
            <option value="">All projects</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {scopedProjectId === null && !privacyEnabled ? <AtriumUsage connection={connection} /> : null}
      <div className="mt-4 grid items-start gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section
          className="min-w-0 rounded-xl border border-border bg-card p-4"
          aria-label="Threads"
        >
          <h3 className="font-semibold">Threads</h3>
          {visibleThreads.length > 0 ? (
            <ul className="mt-2 divide-y divide-border/70">
              {visibleThreads.map((thread) => (
                <li key={thread.id} className="py-0.5">
                  <button
                    type="button"
                    aria-pressed={selected?.id === thread.id}
                    className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent"
                    onClick={() => setThreadId(thread.id)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{thread.title}</span>
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {projectById[thread.projectId]?.name}
                        {thread.session
                          ? ` · ${formatProviderDriverKindLabel(thread.session.provider)}`
                          : ""}
                      </span>
                    </span>
                    <span className="shrink-0 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground">
                      {atriumThreadStatus(thread)}
                    </span>
                    <ChevronRightIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              {bootstrapped ? "No threads in this scope." : "Loading threads…"}
            </p>
          )}
          {lastPage > 0 ? (
            <div className="mt-3 flex items-center justify-between gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page === 0}
                onClick={() => setPageIndex(page - 1)}
              >
                Previous
              </Button>
              <span className="text-xs text-muted-foreground tabular-nums">
                {page + 1} of {lastPage + 1}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page === lastPage}
                onClick={() => setPageIndex(page + 1)}
              >
                Next
              </Button>
            </div>
          ) : null}
        </section>
        {selected ? (
          <AtriumThreadDetail
            key={`${selected.id}:${selected.latestTurn?.turnId ?? ""}`}
            thread={selected}
            turnId={selected.latestTurn?.turnId ?? null}
            connection={connection}
            onOpenThread={() => {
              onClose();
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams({ environmentId, threadId: selected.id }),
              });
            }}
          />
        ) : visibleThreads.length > 0 ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
            Select a thread to see its work and child agents.
          </p>
        ) : null}
      </div>
    </div>
  );
}

export default function TaskAtrium({
  initialEnvironmentId,
  onClose,
}: {
  initialEnvironmentId: EnvironmentId | null;
  onClose: () => void;
}) {
  const [connections, setConnections] = useState(listEnvironmentConnections);
  const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);

  useEffect(() => {
    const refresh = () => setConnections(listEnvironmentConnections());
    const unsubscribe = subscribeEnvironmentConnections(refresh);
    refresh();
    return unsubscribe;
  }, []);

  // An explicitly selected remote stays selected when disconnected. It must
  // never fall through to show another environment's activity or usage.
  const selectedId = environmentId ?? connections[0]?.environmentId ?? null;
  const connection = connections.find((entry) => entry.environmentId === selectedId);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        className="max-h-[85dvh] max-w-5xl"
        bottomStickOnMobile={false}
        data-cafe-window-no-drag="true"
      >
        <DialogHeader className="pb-4">
          <DialogTitle>Task Atrium</DialogTitle>
          <label className="mt-2 flex min-w-0 flex-wrap items-center gap-2 pr-8 text-sm text-muted-foreground">
            Environment
            <select
              aria-label="Environment"
              value={selectedId ?? ""}
              className={SELECT_CLASS}
              onChange={(event) =>
                setEnvironmentId(
                  connections.find((entry) => entry.environmentId === event.currentTarget.value)
                    ?.environmentId ?? null,
                )
              }
            >
              {!connection ? <option value={selectedId ?? ""}>Unavailable</option> : null}
              {connections.map((entry) => (
                <option key={entry.environmentId} value={entry.environmentId}>
                  {entry.knownEnvironment.label}
                </option>
              ))}
            </select>
          </label>
        </DialogHeader>
        {connection ? (
          <AtriumBoard key={connection.environmentId} connection={connection} onClose={onClose} />
        ) : (
          <p className="px-6 pb-6 text-sm text-muted-foreground">
            This environment is unavailable.
          </p>
        )}
      </DialogPopup>
    </Dialog>
  );
}
