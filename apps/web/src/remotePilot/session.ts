import {
  acceptRemotePilotOffer,
  createRemotePilotKey,
  createRemotePilotOffer,
  type RemotePilotMessage,
  type RemotePilotRelay,
  type RemotePilotRelayOptions,
} from "./relay";
import { getRemotePilotPairingMessage, type RemotePilotTransport } from "./relayConfiguration";

const AUTH_RECHECK_MS = 5_000;
const AUTH_FRESHNESS_MS = 2 * AUTH_RECHECK_MS;
const STOP_REVIEW_MS = 30_000;

type Status = Extract<RemotePilotMessage, { type: "status" }>;
type StopRequest = Extract<RemotePilotMessage, { type: "request-stop" }>;
type StopResult = Extract<RemotePilotMessage, { type: "stop-result" }>["result"];

export interface PilotAuthorization {
  readonly role: "owner" | "client";
  readonly method: "browser-session-cookie";
  readonly expiresAt: number;
}

export type PilotActivity =
  | { readonly phase: "running"; readonly turnIdentity: string }
  | { readonly phase: "idle" | "unavailable" };

type PilotScope =
  | {
      readonly role: "host";
      readonly readActivity: () => PilotActivity;
      readonly openConversation: () => void;
    }
  | { readonly role: "viewer"; readonly offer: string };

interface PilotDependencies {
  readonly checkAuthorization: (signal: AbortSignal) => Promise<PilotAuthorization | null>;
  readonly changeProof: (request: PilotProofRequest, signal?: AbortSignal) => Promise<boolean>;
  readonly isScopeAvailable: () => boolean;
  readonly observeScope: (onChange: () => void) => () => void;
}

export type PilotProofRequest =
  | { readonly action: "open" | "close"; readonly offerDigest: string }
  | {
      readonly action: "claim" | "renew" | "check";
      readonly offerDigest: string;
      readonly answerDigest: string;
    };

export interface PilotView {
  readonly phase: "starting" | "pairing" | "connected" | "closed";
  readonly signalingText: string;
  readonly verificationCode: string | null;
  readonly confirmed: boolean;
  readonly activity: Status | null;
  readonly stopPending: boolean;
  readonly message: string | null;
}

export const INITIAL_PILOT_VIEW: PilotView = {
  phase: "starting",
  signalingText: "",
  verificationCode: null,
  confirmed: false,
  activity: null,
  stopPending: false,
  message: null,
};

export function createRemotePilotSession(
  scope: PilotScope,
  deps: PilotDependencies,
  onChange: (view: PilotView) => void,
  pendingTransport?: RemotePilotTransport,
) {
  const turn = pendingTransport?.mode === "turn";
  const reconnectMessage = turn
    ? "The TURN relay closed or expired. Start again to reconnect."
    : "The direct connection closed or expired. Start again to reconnect.";
  const lifetime = new AbortController();
  let started = false;
  let view = INITIAL_PILOT_VIEW;
  let relay: RemotePilotRelay | null = null;
  let authorization: PilotAuthorization | null = null;
  let authorizationFreshUntil = 0;
  let authorizationCheck: Promise<boolean> | null = null;
  let offerDigest: string | null = null;
  let answerDigest: string | null = null;
  let proofFreshUntil = 0;
  let authTimer: ReturnType<typeof setInterval> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let sharedTurn: { identity: string; key: string } | null = null;
  let requestedTurnKey: string | null = null;
  let pending: StopRequest | null = null;
  let pendingDeadline = 0;

  function update(patch: Partial<PilotView>) {
    view = { ...view, ...patch };
    onChange(view);
  }

  function close(message: string | null = null) {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    clearInterval(authTimer);
    clearTimeout(stopTimer);
    unsubscribe?.();
    pendingTransport = undefined;
    relay?.close();
    relay = null;
    authorization = null;
    if (offerDigest) void deps.changeProof({ action: "close", offerDigest }).catch(() => false);
    pending = null;
    sharedTurn = null;
    view = INITIAL_PILOT_VIEW;
    update({ phase: "closed", message });
  }

  function isAuthorized() {
    return (
      !lifetime.signal.aborted &&
      authorization !== null &&
      Date.now() < Math.min(authorization.expiresAt, authorizationFreshUntil) &&
      ((!view.confirmed && view.phase !== "connected") ||
        (answerDigest !== null && Date.now() < proofFreshUntil)) &&
      deps.isScopeAvailable()
    );
  }

  function refreshAuthorization() {
    if (authorizationCheck) return authorizationCheck;
    authorizationCheck = deps
      .checkAuthorization(lifetime.signal)
      .catch(() => null)
      .then(async (result) => {
        if (lifetime.signal.aborted) return false;
        if (
          !result ||
          !deps.isScopeAvailable() ||
          result.expiresAt <= Date.now() ||
          (scope.role === "host" && result.role !== "owner") ||
          (authorization &&
            (authorization.expiresAt !== result.expiresAt ||
              authorization.role !== result.role ||
              authorization.method !== result.method))
        ) {
          close("Club Code could not verify this session. Sign in and start again.");
          return false;
        }
        authorization = result;
        authorizationFreshUntil = Date.now() + AUTH_FRESHNESS_MS;
        if (offerDigest && answerDigest) {
          const active = await deps
            .changeProof(
              { action: scope.role === "host" ? "check" : "renew", offerDigest, answerDigest },
              lifetime.signal,
            )
            .catch(() => false);
          if (lifetime.signal.aborted) return false;
          if (!active) {
            close("Club Code could not verify both sign-ins on this server. Start again.");
            return false;
          }
          proofFreshUntil = Date.now() + AUTH_FRESHNESS_MS;
        }
        return true;
      })
      .finally(() => {
        authorizationCheck = null;
      });
    return authorizationCheck;
  }

  function clearStopRequest() {
    const request = pending;
    pending = null;
    clearTimeout(stopTimer);
    return request;
  }

  function resolveStopRequest(result: StopResult) {
    const request = clearStopRequest();
    if (!request) return;
    relay?.send({ type: "stop-result", requestId: request.requestId, result });
    update({ stopPending: false });
    publishStatus();
  }

  function publishStatus() {
    if (scope.role !== "host" || view.phase !== "connected" || !isAuthorized()) return;
    const activity = scope.readActivity();
    if (activity.phase !== "running") {
      sharedTurn = null;
    } else if (sharedTurn?.identity !== activity.turnIdentity) {
      // A new provider turn always gets a new relay capability. Provider and
      // conversation identifiers stay on the host.
      sharedTurn = { identity: activity.turnIdentity, key: createRemotePilotKey() };
    }
    const expiredRequest =
      pending && pending.turnKey !== sharedTurn?.key ? clearStopRequest() : null;
    if (expiredRequest) {
      relay?.send({
        type: "stop-result",
        requestId: expiredRequest.requestId,
        result: "unavailable",
      });
      update({ stopPending: false });
    }
    const status: Status = sharedTurn
      ? {
          type: "status",
          phase: "running",
          turnKey: sharedTurn.key,
          canRequestStop: requestedTurnKey !== sharedTurn.key,
        }
      : {
          type: "status",
          phase: activity.phase === "idle" ? "idle" : "unavailable",
          canRequestStop: false,
        };
    const previous = view.activity;
    if (
      previous?.phase === status.phase &&
      previous.canRequestStop === status.canRequestStop &&
      (status.phase !== "running" ||
        (previous.phase === "running" && previous.turnKey === status.turnKey))
    ) {
      return;
    }
    if (!relay?.send(status)) {
      close(reconnectMessage);
      return;
    }
    update({ activity: status });
  }

  function keepStopRequest(request: StopRequest) {
    pending = request;
    pendingDeadline = Date.now() + STOP_REVIEW_MS;
    stopTimer = setTimeout(() => {
      if (scope.role === "host") {
        resolveStopRequest("unavailable");
      } else {
        clearStopRequest();
        update({ stopPending: false, message: "The Stop request expired." });
      }
    }, STOP_REVIEW_MS);
    update({ stopPending: true, message: null });
  }

  function onMessage(message: RemotePilotMessage) {
    if (view.phase !== "connected" || !isAuthorized()) return;
    if (scope.role === "host") {
      if (message.type !== "request-stop") return;
      publishStatus();
      if (
        !sharedTurn ||
        sharedTurn.key !== message.turnKey ||
        requestedTurnKey === message.turnKey
      ) {
        return;
      }
      requestedTurnKey = message.turnKey;
      keepStopRequest(message);
      publishStatus();
      return;
    }
    if (message.type === "status") {
      update({
        activity:
          message.phase === "running" && message.turnKey === requestedTurnKey
            ? { ...message, canRequestStop: false }
            : message,
      });
    } else if (message.type === "stop-result" && pending?.requestId === message.requestId) {
      clearStopRequest();
      update({
        stopPending: false,
        message: {
          sent: "The host accepted your request for review.",
          declined: "The host declined the Stop request.",
          unavailable: "The Stop request expired.",
        }[message.result],
      });
    }
  }

  async function start() {
    if (started || lifetime.signal.aborted) return;
    started = true;
    if (!(await refreshAuthorization())) return;
    unsubscribe = deps.observeScope(() => {
      if (!isAuthorized()) close("Club Code closed this remote pilot session.");
      else publishStatus();
    });
    authTimer = setInterval(() => {
      if (!isAuthorized()) {
        close("Club Code could not verify this session. Sign in and start again.");
        return;
      }
      void refreshAuthorization();
    }, AUTH_RECHECK_MS);

    const options: RemotePilotRelayOptions = {
      signal: lifetime.signal,
      isAuthorized,
      onMessage,
      ...(pendingTransport ? { transport: pendingTransport } : {}),
      onStateChange: (state) => {
        if (lifetime.signal.aborted) return;
        if (state === "closed" && relay) {
          close(reconnectMessage);
        } else if (state === "connected") {
          update({ phase: "connected", verificationCode: null, signalingText: "", message: null });
          publishStatus();
        }
      },
    };
    // The native peer owns the TURN configuration once transport setup starts.
    pendingTransport = undefined;
    try {
      const result =
        scope.role === "host"
          ? await createRemotePilotOffer(options)
          : await acceptRemotePilotOffer(scope.offer, options);
      if (!isAuthorized()) {
        result.relay.close();
        close("Club Code closed this remote pilot session.");
        return;
      }
      relay = result.relay;
      offerDigest = result.offerDigest;
      const registered = await deps.changeProof(
        "offer" in result
          ? { action: "open", offerDigest }
          : { action: "claim", offerDigest, answerDigest: result.answerDigest },
        lifetime.signal,
      );
      if (lifetime.signal.aborted) return;
      if (!registered || !isAuthorized()) {
        close(
          "Club Code could not verify this invitation. Sign in to the host’s Club Code server.",
        );
        return;
      }
      if ("answer" in result) {
        answerDigest = result.answerDigest;
        proofFreshUntil = Date.now() + AUTH_FRESHNESS_MS;
      }
      update({
        phase: "pairing",
        signalingText: "offer" in result ? result.offer : result.answer,
        verificationCode: relay.verificationCode,
      });
    } catch (error) {
      close(
        getRemotePilotPairingMessage(
          error,
          "Club Code could not start the connection. Check the pairing text and try again.",
        ),
      );
    }
  }

  return {
    start,
    close,
    async acceptAnswer(answer: string) {
      if (
        scope.role !== "host" ||
        !relay ||
        view.verificationCode ||
        !(await refreshAuthorization())
      )
        return;
      try {
        answerDigest = await relay.acceptAnswer(answer);
        if (!(await refreshAuthorization()) || Date.now() >= proofFreshUntil) return;
        if (relay && isAuthorized() && view.phase === "pairing") {
          update({ verificationCode: relay.verificationCode, message: null });
        }
      } catch (error) {
        if (!lifetime.signal.aborted)
          update({
            message: getRemotePilotPairingMessage(
              error,
              "Club Code could not use that answer. Check the answer and try again.",
            ),
          });
      }
    },
    async confirmPairing(code: string) {
      if (
        view.phase !== "pairing" ||
        view.confirmed ||
        !answerDigest ||
        !(await refreshAuthorization()) ||
        Date.now() >= proofFreshUntil
      )
        return;
      if (relay?.confirmPairing(code.trim().toLowerCase())) {
        update({ confirmed: true, message: null });
      } else if (!lifetime.signal.aborted) {
        update({ message: "The verification codes do not match. Compare both screens again." });
      }
    },
    requestStop() {
      const status = view.activity;
      if (
        scope.role !== "viewer" ||
        pending ||
        status?.phase !== "running" ||
        !status.canRequestStop ||
        requestedTurnKey === status.turnKey ||
        !isAuthorized()
      )
        return;
      const request: StopRequest = {
        type: "request-stop",
        turnKey: status.turnKey,
        requestId: createRemotePilotKey(),
      };
      if (relay?.send(request)) {
        requestedTurnKey = status.turnKey;
        update({ activity: { ...status, canRequestStop: false } });
        keepStopRequest(request);
      }
    },
    async reviewStop() {
      const request = pending;
      if (scope.role !== "host" || !request || !(await refreshAuthorization())) return;
      publishStatus();
      if (
        request !== pending ||
        request.turnKey !== sharedTurn?.key ||
        Date.now() >= pendingDeadline
      )
        return;
      resolveStopRequest("sent");
      scope.openConversation();
    },
    declineStop() {
      if (scope.role === "host" && isAuthorized()) resolveStopRequest("declined");
    },
  };
}
