import type { EnvironmentId, ThreadId } from "@cafecode/contracts";

import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary";
import { readEnvironmentConnection, subscribeEnvironmentConnections } from "~/environments/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getWsConnectionStatus, wsConnectionStatusAtom } from "~/rpc/wsConnectionState";
import { selectSidebarThreadSummaryByRef, useStore } from "~/store";

import type { PilotActivity, PilotAuthorization } from "./session";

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
  const readThread = () =>
    threadId === undefined
      ? undefined
      : selectSidebarThreadSummaryByRef(useStore.getState(), { environmentId, threadId });

  function isScopeAvailable() {
    if (
      connection?.kind !== "primary" ||
      readEnvironmentConnection(environmentId) !== connection ||
      getWsConnectionStatus().phase !== "connected" ||
      !navigator.onLine
    )
      return false;
    return threadId === undefined || readThread()?.archivedAt === null;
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
    isScopeAvailable,
    readActivity,
    observeScope(listener: () => void) {
      const unsubscribeConnections = subscribeEnvironmentConnections(listener);
      const unsubscribeWs = appAtomRegistry.subscribe(wsConnectionStatusAtom, listener);
      let lastThread = readThread();
      const unsubscribeThread =
        threadId === undefined
          ? undefined
          : useStore.subscribe(() => {
              const next = readThread();
              if (next === lastThread) return;
              lastThread = next;
              listener();
            });
      window.addEventListener("offline", listener);
      return () => {
        unsubscribeConnections();
        unsubscribeWs();
        unsubscribeThread?.();
        window.removeEventListener("offline", listener);
      };
    },
  };
}
