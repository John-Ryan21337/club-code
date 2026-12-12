import type { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { isLoopbackHostname, usePrimaryEnvironmentId } from "~/environments/primary";
import { selectEnvironmentState, useStore } from "~/store";
import { useUiStateStore } from "~/uiStateStore";

import { bindClubPilotScope, isPilotProjectShareable } from "./clubScope";
import { REMOTE_PILOT_SIGNAL_LIMIT } from "./relay";
import type { RemotePilotConnectionMode, RemotePilotTurnSettings } from "./relayConfiguration";
import { createRemotePilotSession, INITIAL_PILOT_VIEW, type PilotView } from "./session";

type PilotSession = ReturnType<typeof createRemotePilotSession>;
type PilotMode = "host" | "viewer";
const EMPTY_TURN_SETTINGS: RemotePilotTurnSettings = {
  host: "",
  port: "5349",
  username: "",
  password: "",
};

export function RemotePilotSettings({ isOwner }: { isOwner: boolean }) {
  const [enabled, setEnabled] = useState(false);
  const environmentId = usePrimaryEnvironmentId();
  const supported = window.isSecureContext && typeof RTCPeerConnection === "function";
  const canHost =
    isOwner && (Boolean(window.desktopBridge) || isLoopbackHostname(window.location.hostname));

  return (
    <SettingsSection id="remote-pilot" title="Remote pilot">
      <SettingsRow
        title="Share live conversation status"
        description="Sign in on both devices to the same Club Code server. Share one conversation’s status and review Stop requests."
        control={
          <Button
            variant="outline"
            disabled={!supported || !environmentId}
            onClick={() => setEnabled(!enabled)}
          >
            {enabled ? "Close remote pilot" : "Open remote pilot"}
          </Button>
        }
      />
      {enabled && supported && environmentId ? (
        <PilotPanel
          key={`${environmentId}:${canHost}`}
          environmentId={environmentId}
          canHost={canHost}
        />
      ) : null}
      {!supported ? (
        <p className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
          Open Club Code in its desktop app or a browser that supports WebRTC on a secure
          connection.
        </p>
      ) : null}
    </SettingsSection>
  );
}

function PilotPanel({
  environmentId,
  canHost,
}: {
  environmentId: EnvironmentId;
  canHost: boolean;
}) {
  const navigate = useNavigate();
  const [mode, setMode] = useState<PilotMode>("viewer");
  const [threadId, setThreadId] = useState<ThreadId | "">("");
  const [offerText, setOfferText] = useState("");
  const [turnDraft, setTurnDraft] = useState<RemotePilotTurnSettings | null>(null);
  const [connectionMode, setConnectionMode] = useState<RemotePilotConnectionMode>("direct");
  const [view, setView] = useState<PilotView | null>(null);
  const [activeSession, setActiveSession] = useState<PilotSession | null>(null);
  const controller = useRef<PilotSession | null>(null);
  const inputId = useId();
  const threadIds = useStore((state) => selectEnvironmentState(state, environmentId).threadIds);
  const threadShells = useStore(
    (state) => selectEnvironmentState(state, environmentId).threadShellById,
  );
  const projects = useStore((state) => selectEnvironmentState(state, environmentId).projectById);
  const privacyEnabled = useUiStateStore((state) => state.meetingPrivacyEnabled);
  const hiddenProjectKeys = useUiStateStore((state) => state.meetingPrivacyHiddenProjectKeys);
  const conversations = useMemo(() => {
    const hiddenKeys = new Set(hiddenProjectKeys);
    const visibleProjects = new Map(
      Object.values(projects)
        .filter((project) => isPilotProjectShareable(project, privacyEnabled, hiddenKeys))
        .map((project) => [project.id, project]),
    );
    return threadIds.flatMap((id) => {
      const thread = threadShells[id];
      const project =
        thread?.archivedAt === null ? visibleProjects.get(thread.projectId) : undefined;
      return thread && project
        ? [{ id: thread.id, title: thread.title, projectName: project.name }]
        : [];
    });
  }, [projects, privacyEnabled, hiddenProjectKeys, threadIds, threadShells]);
  const selectedConversation = conversations.find((conversation) => conversation.id === threadId);
  // Clear revoked selections before rendering so unhide always requires a new selection.
  if (threadId && !selectedConversation) {
    setThreadId("");
    setTurnDraft(null);
  }
  const turnSelected = turnDraft !== null;

  useEffect(() => {
    const onPageHide = () => {
      setTurnDraft(null);
      setOfferText("");
      controller.current?.close();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      const session = controller.current;
      controller.current = null;
      session?.close();
    };
  }, []);

  useEffect(() => {
    if (!turnSelected) return;
    try {
      const binding = bindClubPilotScope(
        environmentId,
        mode === "host" && threadId ? threadId : undefined,
      );
      return binding.observeScope(() => {
        if (!binding.isScopeAvailable()) setTurnDraft(null);
      });
    } catch {
      setTurnDraft(null);
    }
  }, [turnSelected, environmentId, mode, threadId]);

  function chooseRole(next: PilotMode) {
    if (next === mode) return;
    setTurnDraft(null);
    setOfferText("");
    setMode(next);
  }

  function begin() {
    if (controller.current) return;
    const selectedThreadId = mode === "host" ? selectedConversation?.id : undefined;
    if (mode === "host" && (!canHost || !selectedThreadId)) return;
    const offer = offerText.trim();
    setOfferText("");
    setConnectionMode(turnDraft ? "turn" : "direct");
    setTurnDraft(null);
    try {
      const binding = bindClubPilotScope(environmentId, selectedThreadId);
      const session = createRemotePilotSession(
        selectedThreadId
          ? {
              role: "host",
              readActivity: binding.readActivity,
              openConversation: () => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId, threadId: selectedThreadId },
                });
              },
            }
          : { role: "viewer", offer },
        binding,
        (next) => {
          if (controller.current === session) setView(next);
        },
        turnDraft ? { mode: "turn", turn: turnDraft } : undefined,
      );
      controller.current = session;
      setActiveSession(session);
      setView(INITIAL_PILOT_VIEW);
      void session.start();
    } catch {
      setView({
        ...INITIAL_PILOT_VIEW,
        phase: "closed",
        message: "Club Code could not open the remote pilot. Check your connection and try again.",
      });
    }
  }

  function reset() {
    const session = controller.current;
    controller.current = null;
    session?.close();
    setTurnDraft(null);
    setOfferText("");
    setActiveSession(null);
    setView(null);
  }

  return (
    <div className="grid gap-3 border-t border-border/60 px-4 py-4 text-sm sm:px-5">
      {!view ? (
        <>
          {canHost ? (
            <div className="flex flex-wrap gap-2" aria-label="Remote pilot role">
              <Button
                variant={mode === "host" ? "default" : "outline"}
                aria-pressed={mode === "host"}
                onClick={() => chooseRole("host")}
              >
                Share a conversation
              </Button>
              <Button
                variant={mode === "viewer" ? "default" : "outline"}
                aria-pressed={mode === "viewer"}
                onClick={() => chooseRole("viewer")}
              >
                Join a remote pilot
              </Button>
            </div>
          ) : null}
          {mode === "host" && canHost ? (
            <>
              <label htmlFor={inputId} className="text-xs font-medium">
                Conversation to share
              </label>
              <select
                id={inputId}
                className="min-h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-ring/60"
                value={selectedConversation?.id ?? ""}
                onChange={(event) => {
                  setTurnDraft(null);
                  setThreadId(
                    conversations.find(
                      (conversation) => conversation.id === event.currentTarget.value,
                    )?.id ?? "",
                  );
                }}
              >
                <option value="">Select a conversation</option>
                {conversations.map((conversation) => (
                  <option key={conversation.id} value={conversation.id}>
                    {conversation.projectName} / {conversation.title}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <>
              <label htmlFor={inputId} className="text-xs font-medium">
                Offer from the host
              </label>
              <Textarea
                id={inputId}
                value={offerText}
                maxLength={REMOTE_PILOT_SIGNAL_LIMIT}
                spellCheck={false}
                onChange={(event) => setOfferText(event.target.value)}
              />
            </>
          )}
          <PilotConnectionSettings value={turnDraft} onChange={setTurnDraft} />
          <div>
            <Button
              disabled={mode === "host" ? !selectedConversation : !offerText.trim()}
              onClick={begin}
            >
              {mode === "host" ? "Create offer" : "Create answer"}
            </Button>
          </div>
        </>
      ) : null}
      {view?.phase === "starting" ? (
        <p role="status">
          {connectionMode === "turn"
            ? "Preparing the TURN relay…"
            : "Preparing the direct connection…"}
        </p>
      ) : null}
      {view?.phase === "pairing" && activeSession ? (
        <PairingControls
          mode={mode}
          connectionMode={connectionMode}
          view={view}
          session={activeSession}
        />
      ) : null}
      {view?.phase === "connected" && activeSession ? (
        <PilotActivityControls
          mode={mode}
          connectionMode={connectionMode}
          view={view}
          session={activeSession}
          conversationTitle={selectedConversation?.title}
        />
      ) : null}
      {view?.message ? (
        <p role="status" className="text-xs text-muted-foreground">
          {view.message}
        </p>
      ) : null}
      {view ? (
        <div>
          <Button variant="outline" onClick={reset}>
            {view.phase === "closed" ? "Start again" : "End session"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function PilotConnectionSettings({
  value,
  onChange,
}: {
  value: RemotePilotTurnSettings | null;
  onChange: (value: RemotePilotTurnSettings | null) => void;
}) {
  return (
    <div className="grid gap-2">
      <label className="flex items-center gap-2 text-xs font-medium">
        <input
          type="checkbox"
          checked={value !== null}
          onChange={(event) => onChange(event.currentTarget.checked ? EMPTY_TURN_SETTINGS : null)}
        />
        Use a TURN relay
      </label>
      {value ? (
        <fieldset className="grid gap-3 rounded-lg border border-border/60 p-3">
          <legend className="px-1 text-xs font-medium">TURN over TLS for this session</legend>
          <p className="text-xs text-muted-foreground">
            Enable TURN on both devices and enter temporary credentials on each. Pairing text
            includes the allocated relay address. The relay service can see IP addresses and
            connection timing.
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1 text-xs">
              TURN server host
              <Input
                value={value.host}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={253}
                onChange={(event) => onChange({ ...value, host: event.currentTarget.value })}
              />
            </label>
            <label className="grid gap-1 text-xs">
              TURN server port
              <Input
                value={value.port}
                autoComplete="off"
                inputMode="numeric"
                maxLength={5}
                onChange={(event) => onChange({ ...value, port: event.currentTarget.value })}
              />
            </label>
            <label className="grid gap-1 text-xs">
              Temporary TURN username
              <Input
                value={value.username}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={256}
                onChange={(event) => onChange({ ...value, username: event.currentTarget.value })}
              />
            </label>
            <label className="grid gap-1 text-xs">
              Temporary TURN password
              <Input
                type="password"
                value={value.password}
                autoComplete="off"
                maxLength={256}
                onChange={(event) => onChange({ ...value, password: event.currentTarget.value })}
              />
            </label>
          </div>
        </fieldset>
      ) : null}
    </div>
  );
}

function PairingControls({
  mode,
  connectionMode,
  view,
  session,
}: {
  mode: PilotMode;
  connectionMode: RemotePilotConnectionMode;
  view: PilotView;
  session: PilotSession;
}) {
  const [answer, setAnswer] = useState("");
  const [code, setCode] = useState("");
  const [copyMessage, setCopyMessage] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const outgoingId = useId();
  const incomingId = useId();
  const codeId = useId();
  const outgoingLabel = mode === "host" ? "Offer" : "Answer";

  function submit(action: () => Promise<void>) {
    setIsSubmitting(true);
    void action().finally(() => setIsSubmitting(false));
  }

  return (
    <div className="grid gap-3">
      <p className="text-xs text-muted-foreground">
        Send the {outgoingLabel.toLowerCase()} only to the person you want to pair with.{" "}
        {connectionMode === "turn"
          ? "Enable TURN on both devices."
          : "Use the same private network."}
      </p>
      <label htmlFor={outgoingId} className="text-xs font-medium">
        {outgoingLabel} to share
      </label>
      <Textarea id={outgoingId} value={view.signalingText} readOnly spellCheck={false} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          onClick={() => {
            if (!navigator.clipboard) {
              setCopyMessage("Select and copy the text above.");
              return;
            }
            void navigator.clipboard.writeText(view.signalingText).then(
              () => setCopyMessage(`${outgoingLabel} copied.`),
              () => setCopyMessage("Select and copy the text above."),
            );
          }}
        >
          Copy {outgoingLabel.toLowerCase()}
        </Button>
        {copyMessage ? (
          <span role="status" className="text-xs text-muted-foreground">
            {copyMessage}
          </span>
        ) : null}
      </div>
      {mode === "host" && !view.verificationCode ? (
        <>
          <label htmlFor={incomingId} className="text-xs font-medium">
            Answer from the other device
          </label>
          <Textarea
            id={incomingId}
            value={answer}
            maxLength={REMOTE_PILOT_SIGNAL_LIMIT}
            spellCheck={false}
            onChange={(event) => setAnswer(event.target.value)}
          />
          <div>
            <Button
              disabled={!answer.trim() || isSubmitting}
              onClick={() => submit(() => session.acceptAnswer(answer.trim()))}
            >
              Use answer
            </Button>
          </div>
        </>
      ) : null}
      {view.verificationCode ? (
        <>
          <p className="text-xs text-muted-foreground">
            Verify the person's identity in person or on a trusted call. Compare the verification
            codes on both screens.
          </p>
          <p className="text-xs">
            Verification code{" "}
            <code className="ml-1 break-all rounded bg-muted px-1.5 py-0.5 text-sm">
              {view.verificationCode}
            </code>
          </p>
          {view.confirmed ? null : (
            <>
              <label htmlFor={codeId} className="text-xs font-medium">
                Code from the other device
              </label>
              <Input
                id={codeId}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                maxLength={29}
                autoComplete="off"
                spellCheck={false}
              />
              <div>
                <Button
                  disabled={!code.trim() || isSubmitting}
                  onClick={() => submit(() => session.confirmPairing(code))}
                >
                  Confirm pairing
                </Button>
              </div>
            </>
          )}
        </>
      ) : null}
      {view.confirmed ? (
        <p role="status">
          {connectionMode === "turn"
            ? "Waiting for the TURN relay."
            : "Waiting for the direct connection."}
        </p>
      ) : null}
    </div>
  );
}

function PilotActivityControls({
  mode,
  connectionMode,
  view,
  session,
  conversationTitle,
}: {
  mode: PilotMode;
  connectionMode: RemotePilotConnectionMode;
  view: PilotView;
  session: PilotSession;
  conversationTitle: string | undefined;
}) {
  const [reviewing, setReviewing] = useState(false);
  return (
    <>
      <p role="status" className="font-medium">
        {connectionMode === "turn" ? "TURN relay active" : "Direct connection active"}
      </p>
      {mode === "host" && conversationTitle ? (
        <p className="break-words">Sharing {conversationTitle}</p>
      ) : null}
      <p role="status" className="text-xs text-muted-foreground">
        {view.activity?.phase === "running"
          ? "A turn is running."
          : view.activity?.phase === "idle"
            ? "No turn is running."
            : "Conversation status unavailable."}
      </p>
      {mode === "host" && view.stopPending ? (
        <div className="grid gap-2 rounded-lg border border-border/60 p-3">
          <p role="status">The other device requests a Stop.</p>
          <p className="text-xs text-muted-foreground">
            Open the conversation to review the request. Use Stop in the conversation if you want to
            stop the current turn.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={reviewing}
              onClick={() => {
                setReviewing(true);
                void session.reviewStop().finally(() => setReviewing(false));
              }}
            >
              Review in conversation
            </Button>
            <Button variant="outline" onClick={session.declineStop}>
              Decline
            </Button>
          </div>
        </div>
      ) : null}
      {mode === "viewer" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            disabled={view.stopPending || !view.activity?.canRequestStop}
            onClick={session.requestStop}
          >
            Request Stop
          </Button>
          {view.stopPending ? (
            <p role="status" className="text-xs text-muted-foreground">
              Waiting for the host to review your request.
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
