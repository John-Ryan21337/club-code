import type { EnvironmentId, ThreadId } from "@cafecode/contracts";

import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary";
import { readEnvironmentConnection, subscribeEnvironmentConnections } from "~/environments/runtime";
import { isProjectHiddenForMeeting } from "~/meetingPrivacy";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getWsConnectionStatus, wsConnectionStatusAtom } from "~/rpc/wsConnectionState";
import { selectEnvironmentState, useStore } from "~/store";
import type { Project } from "~/types";
import { useUiStateStore } from "~/uiStateStore";

import type { PilotActivity, PilotAuthorization, PilotProofRequest } from "./session";

const AUTH_REQUEST_TIMEOUT_MS = 4_000;

async function checkAuthorization(
  url: string,
  signal: AbortSignal,
): Promise<PilotAuthorization | null> {
  const response = await fetch(url, {
    cache: "no-store",
    credentials: "include",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS)]),
  });
  if (!response.ok) return null;
  const state: {
    readonly authenticated?: unknown;
    readonly auth?: { readonly policy?: unknown };
    readonly role?: unknown;
    readonly sessionMethod?: unknown;
    readonly expiresAt?: unknown;
  } = await response.json();
  if (
    state.authenticated !== true ||
    (state.auth?.policy !== "desktop-managed-local" &&
      state.auth?.policy !== "loopback-browser" &&
      state.auth?.policy !== "remote-reachable") ||
    (state.role !== "owner" && state.role !== "client") ||
    state.sessionMethod !== "browser-session-cookie" ||
    typeof state.expiresAt !== "string"
  )
    return null;

  const expiresAt = Date.parse(state.expiresAt);
  return Number.isFinite(expiresAt)
    ? { role: state.role, method: state.sessionMethod, expiresAt }
    : null;
}

export function bindClubPilotScope(environmentId: EnvironmentId, threadId?: ThreadId) {
  const connection = readEnvironmentConnection(environmentId);
  const url = resolvePrimaryEnvironmentHttpUrl("/api/auth/session");
  const proofUrl = resolvePrimaryEnvironmentHttpUrl("/api/auth/remote-pilot");
  function readThread() {
    if (threadId === undefined) return undefined;
    const environment = selectEnvironmentState(useStore.getState(), environmentId);
    const thread = environment.sidebarThreadSummaryById[threadId];
    if (thread?.archivedAt !== null || !Object.hasOwn(environment.projectById, thread.projectId)) {
      return undefined;
    }
    const privacy = useUiStateStore.getState();
    const project = environment.projectById[thread.projectId];
    return isPilotProjectShareable(
      project,
      privacy.meetingPrivacyEnabled,
      new Set(privacy.meetingPrivacyHiddenProjectKeys),
    )
      ? thread
      : undefined;
  }

  function isScopeAvailable() {
    if (
      connection?.kind !== "primary" ||
      readEnvironmentConnection(environmentId) !== connection ||
      getWsConnectionStatus().phase !== "connected" ||
      !navigator.onLine
    )
      return false;
    return threadId === undefined || readThread() !== undefined;
  }

  function readActivity(): PilotActivity {
    const thread = readThread();
    if (!thread || !isScopeAvailable()) return { phase: "unavailable" };
    const activeTurnId = thread.session?.activeTurnId;
    const latest = thread.latestTurn;
    if (
      thread.session?.status === "running" &&
      activeTurnId &&
      (latest?.turnId !== activeTurnId || latest.state === "running")
    ) {
      return { phase: "running", turnIdentity: activeTurnId };
    }
    if (latest?.state === "running") return { phase: "running", turnIdentity: latest.turnId };
    return thread.session?.status === "running" && !activeTurnId
      ? { phase: "unavailable" }
      : { phase: "idle" };
  }

  return {
    checkAuthorization: (signal: AbortSignal) => checkAuthorization(url, signal),
    async changeProof(request: PilotProofRequest, signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS);
      const response = await fetch(proofUrl, {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        keepalive: request.action === "close",
      });
      return response.status === 204;
    },
    isScopeAvailable,
    readActivity,
    observeScope(listener: () => void) {
      const unsubscribeConnections = subscribeEnvironmentConnections(listener);
      const unsubscribeWs = appAtomRegistry.subscribe(wsConnectionStatusAtom, listener);
      let lastThread = readThread();
      function observeThread() {
        const next = readThread();
        if (next === lastThread) return;
        lastThread = next;
        listener();
      }
      const unsubscribeThread =
        threadId === undefined
          ? undefined
          : useStore.subscribe((state, previous) => {
              const environment = selectEnvironmentState(state, environmentId);
              const lastEnvironment = selectEnvironmentState(previous, environmentId);
              if (
                environment.sidebarThreadSummaryById[threadId] !==
                  lastEnvironment.sidebarThreadSummaryById[threadId] ||
                environment.projectById !== lastEnvironment.projectById
              )
                observeThread();
            });
      const unsubscribePrivacy =
        threadId === undefined
          ? undefined
          : useUiStateStore.subscribe((state, previous) => {
              if (
                state.meetingPrivacyEnabled !== previous.meetingPrivacyEnabled ||
                state.meetingPrivacyHiddenProjectKeys !== previous.meetingPrivacyHiddenProjectKeys
              )
                observeThread();
            });
      window.addEventListener("offline", listener);
      return () => {
        unsubscribeConnections();
        unsubscribeWs();
        unsubscribeThread?.();
        unsubscribePrivacy?.();
        window.removeEventListener("offline", listener);
      };
    },
  };
}

export function isPilotProjectShareable(
  project: Project | undefined,
  privacyEnabled: boolean,
  hiddenProjectKeys: ReadonlySet<string>,
): project is Project {
  return (
    project !== undefined &&
    !isProjectHiddenForMeeting({ project, enabled: privacyEnabled, hiddenProjectKeys })
  );
}
