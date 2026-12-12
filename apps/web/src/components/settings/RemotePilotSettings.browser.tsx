import "../../index.css";

import {
  DEFAULT_THREAD_AUTO_NUDGE_SUMMARY,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationThreadShell,
} from "@cafecode/contracts";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { render } from "vitest-browser-react";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import { meetingPrivacyProjectKey } from "../../meetingPrivacy";
import { RemotePilotSettings } from "../../remotePilot/RemotePilotSettings";
import {
  createRemotePilotKey,
  type RemotePilotMessage,
  type RemotePilotRelay,
  type RemotePilotRelayOptions,
} from "../../remotePilot/relay";
import {
  recordWsConnectionOpened,
  resetWsConnectionStateForTests,
} from "../../rpc/wsConnectionState";
import { useStore } from "../../store";
import { useUiStateStore } from "../../uiStateStore";

const mock = vi.hoisted(() => ({ createOffer: vi.fn(), connection: { kind: "primary" } }));
vi.mock("../../environments/primary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../environments/primary")>()),
  usePrimaryEnvironmentId: () => "remote-pilot-env",
  resolvePrimaryEnvironmentHttpUrl: (path: string) =>
    new URL(path, window.location.origin).toString(),
}));
vi.mock("../../environments/runtime", () => ({
  readEnvironmentConnection: () => mock.connection,
  resolveEnvironmentHttpUrl: () => null,
  subscribeEnvironmentConnections: () => () => {},
}));
vi.mock("../../remotePilot/relay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../remotePilot/relay")>()),
  createRemotePilotOffer: mock.createOffer,
}));

it.each(["local review", "meeting privacy", "project removal", "TURN relay"] as const)(
  "pairs with explicit owner permission and keeps the conversation scoped through %s",
  async (scenario) => {
    const code = "1234-5678-90ab-cdef-1234-5678";
    const environmentId = EnvironmentId.make("remote-pilot-env");
    const threadId = ThreadId.make("remote-pilot-thread");
    const projectId = ProjectId.make("remote-pilot-project");
    const hiddenProjectId = ProjectId.make("private-pilot-project");
    const missingProjectId = ProjectId.make("missing-pilot-project");
    const workspaceRoot = "/workspace/demo";
    const privateWorkspaceRoot = "/workspace/private";
    const now = new Date().toISOString();
    const thread: OrchestrationThreadShell = {
      id: threadId,
      projectId,
      title: "Example conversation",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: {
        turnId: TurnId.make("running-turn"),
        state: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        assistantMessageId: null,
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      session: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      autoNudge: DEFAULT_THREAD_AUTO_NUDGE_SUMMARY,
      manualFollowUpCount: 0,
    };
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [
          {
            id: projectId,
            title: "Demo project",
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
          {
            id: hiddenProjectId,
            title: "Private project",
            workspaceRoot: privateWorkspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        ],
        updatedAt: now,
        threads: [
          thread,
          {
            ...thread,
            id: ThreadId.make("private-pilot-thread"),
            projectId: hiddenProjectId,
            title: "Private conversation",
          },
          {
            ...thread,
            id: ThreadId.make("orphan-pilot-thread"),
            projectId: missingProjectId,
            title: "Orphan conversation",
          },
        ],
      },
      environmentId,
    );
    const privacy = useUiStateStore.getState();
    privacy.setMeetingPrivacyEnabled(true);
    privacy.setProjectMeetingPrivacyHidden(
      meetingPrivacyProjectKey({ environmentId, cwd: privateWorkspaceRoot }),
      true,
    );
    const publicProjectKey = meetingPrivacyProjectKey({ environmentId, cwd: workspaceRoot });
    recordWsConnectionOpened();
    const offerDigest = "a".repeat(64);
    const answerDigest = "b".repeat(64);
    const auth = vi.spyOn(window, "fetch").mockImplementation(async (input, options) => {
      if (input === new URL("/api/auth/remote-pilot", window.location.origin).toString()) {
        expect(options).toMatchObject({
          method: "POST",
          mode: "same-origin",
          credentials: "same-origin",
        });
        const proof = JSON.parse(String(options?.body));
        expect(proof.offerDigest).toBe(offerDigest);
        expect(String(options?.body)).not.toContain("synthetic");
        expect(String(options?.body)).not.toContain("relay.example");
        if (proof.action === "check") expect(proof.answerDigest).toBe(answerDigest);
        return new Response(null, { status: 204 });
      }
      if (input !== new URL("/api/auth/session", window.location.origin).toString())
        throw new Error("Unexpected request.");
      return Response.json({
        authenticated: true,
        auth: { policy: "loopback-browser" },
        role: "owner",
        sessionMethod: "browser-session-cookie",
        expiresAt: new Date(new Date(now).getTime() + 60_000).toISOString(),
      });
    });
    let offerAccepted = false;
    let options: RemotePilotRelayOptions | undefined;
    const relay = {
      state: "pairing",
      get verificationCode() {
        return offerAccepted ? code : null;
      },
      acceptAnswer: vi.fn(async () => {
        offerAccepted = true;
        return answerDigest;
      }),
      confirmPairing: vi.fn((value: string) => value === code),
      send: vi.fn<(message: RemotePilotMessage) => boolean>(() => true),
      close: vi.fn(),
    } satisfies RemotePilotRelay;
    mock.createOffer.mockImplementation(async (nextOptions: RemotePilotRelayOptions) => {
      options = nextOptions;
      return { relay, offer: "test-offer", offerDigest };
    });

    const root = createRootRoute();
    const settings = createRoute({
      getParentRoute: () => root,
      path: "/settings/connections",
      component: () => (
        <main className="mx-auto max-w-4xl px-4 py-6">
          <RemotePilotSettings isOwner />
        </main>
      ),
    });
    const chat = createRoute({
      getParentRoute: () => root,
      path: "/$environmentId/$threadId",
      component: () => <p>Local conversation review</p>,
    });
    const router = createRouter({
      routeTree: root.addChildren([settings, chat]),
      history: createMemoryHistory({ initialEntries: ["/settings/connections#remote-pilot"] }),
    });
    const screen = await render(<RouterProvider router={router} />);
    try {
      await expect.element(page.getByRole("heading", { name: "Remote pilot" })).toBeVisible();
      expect(auth).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Open remote pilot" }).click();
      const turnToggle = page.getByRole("checkbox", { name: "Use a TURN relay" });
      await expect.element(turnToggle).not.toBeChecked();
      expect(mock.createOffer).not.toHaveBeenCalled();
      if (scenario === "local review" && import.meta.env.VITE_CAPTURE_REMOTE_PILOT === "1") {
        await page.viewport(390, 844);
        await page.screenshot({
          path: "../../../../../.task-tmp/remote-pilot-viewer.png",
          save: true,
        });
        await page.viewport(1120, 768);
      }
      await page.getByRole("button", { name: "Share a conversation" }).click();
      const select = page.getByLabelText("Conversation to share");
      const createOffer = page.getByRole("button", { name: "Create offer" });
      expect(select.element().textContent).not.toContain("Private");
      expect(select.element().textContent).not.toContain("Orphan");
      await select.selectOptions(threadId);
      if (scenario === "TURN relay") {
        await turnToggle.click();
        await page.getByLabelText("TURN server host").fill("relay.example");
        await page.getByLabelText("Temporary TURN username").fill("synthetic-user");
        await page.getByLabelText("Temporary TURN password").fill("synthetic-password");
        await turnToggle.click();
        await turnToggle.click();
        await expect.element(page.getByLabelText("Temporary TURN username")).toHaveValue("");
        await expect.element(page.getByLabelText("Temporary TURN password")).toHaveValue("");
        await page.getByLabelText("TURN server host").fill("relay.example");
        await page.getByLabelText("Temporary TURN username").fill("synthetic-user");
        await page.getByLabelText("Temporary TURN password").fill("synthetic-password");
        expect(auth).not.toHaveBeenCalled();
        expect(mock.createOffer).not.toHaveBeenCalled();
      }
      if (scenario === "meeting privacy") {
        privacy.setProjectMeetingPrivacyHidden(publicProjectKey, true);
        await expect.element(select).toHaveValue("");
        await expect.element(createOffer).toBeDisabled();
        privacy.setProjectMeetingPrivacyHidden(publicProjectKey, false);
        await expect.element(select).toHaveValue("");
        await select.selectOptions(threadId);
      }
      await createOffer.click();
      await expect.element(page.getByLabelText("Offer to share")).toHaveValue("test-offer");
      if (scenario === "TURN relay") {
        expect(options?.transport).toEqual({
          mode: "turn",
          turn: {
            host: "relay.example",
            port: "5349",
            username: "synthetic-user",
            password: "synthetic-password",
          },
        });
        await expect
          .element(page.getByLabelText("Temporary TURN password"))
          .not.toBeInTheDocument();
      } else {
        expect(options?.transport).toBeUndefined();
      }
      await page.getByLabelText("Answer from the other device").fill("test-answer");
      await page.getByRole("button", { name: "Use answer" }).click();
      await page.getByLabelText("Code from the other device").fill("invalid-code");
      await page.getByRole("button", { name: "Confirm pairing" }).click();
      await expect.element(page.getByText(/verification codes do not match/)).toBeVisible();
      expect(relay.send).not.toHaveBeenCalled();
      await page.getByLabelText("Code from the other device").fill(code);
      await page.getByRole("button", { name: "Confirm pairing" }).click();
      await expect
        .element(
          page.getByText(
            scenario === "TURN relay"
              ? "Waiting for the TURN relay."
              : "Waiting for the direct connection.",
          ),
        )
        .toBeVisible();
      options?.onStateChange?.("connected");
      await expect.element(page.getByText("A turn is running.")).toBeVisible();

      const status = relay.send.mock.calls[0]?.[0];
      if (status?.type !== "status" || status.phase !== "running")
        throw new Error("Expected running status.");
      options?.onMessage({
        type: "request-stop",
        requestId: createRemotePilotKey(),
        turnKey: status.turnKey,
      });
      await expect.element(page.getByText("The other device requests a Stop.")).toBeVisible();
      expect(router.state.location.pathname).toBe("/settings/connections");
      if (scenario === "TURN relay") {
        await expect.element(page.getByText("TURN relay active")).toBeVisible();
        await page.getByRole("button", { name: "End session" }).click();
        await expect.element(turnToggle).not.toBeChecked();
        await turnToggle.click();
        await expect.element(page.getByLabelText("TURN server host")).toHaveValue("");
        await expect.element(page.getByLabelText("Temporary TURN username")).toHaveValue("");
        await expect.element(page.getByLabelText("Temporary TURN password")).toHaveValue("");
        await page.getByLabelText("Temporary TURN password").fill("synthetic-cancel");
        await page.getByRole("button", { name: "Join a remote pilot" }).click();
        await expect.element(turnToggle).not.toBeChecked();
      } else if (scenario !== "local review") {
        if (scenario === "meeting privacy") {
          privacy.setProjectMeetingPrivacyHidden(publicProjectKey, true);
        } else {
          useStore
            .getState()
            .applyShellEvent({ kind: "project-removed", sequence: 2, projectId }, environmentId);
        }
        await expect.element(page.getByRole("button", { name: "Start again" })).toBeVisible();
        await expect
          .element(page.getByRole("button", { name: "Review in conversation" }))
          .not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain("Example conversation");
        expect(options?.isAuthorized()).toBe(false);
        expect(router.state.location.pathname).toBe("/settings/connections");
      } else {
        if (import.meta.env.VITE_CAPTURE_REMOTE_PILOT === "1") {
          await page.screenshot({
            path: "../../../../../.task-tmp/remote-pilot-host.png",
            save: true,
          });
        }
        await page.getByRole("button", { name: "Review in conversation" }).click();
        await expect.element(page.getByText("Local conversation review")).toBeVisible();
        expect(router.state.location.pathname).toBe(`/${environmentId}/${threadId}`);
      }
      expect(relay.close).toHaveBeenCalledOnce();
    } finally {
      await screen.unmount();
      auth.mockRestore();
      mock.createOffer.mockReset();
      privacy.setMeetingPrivacyEnabled(false);
      privacy.clearMeetingPrivacyHiddenProjects();
      resetWsConnectionStateForTests();
      useStore.getState().removeEnvironmentState(environmentId);
    }
  },
);
