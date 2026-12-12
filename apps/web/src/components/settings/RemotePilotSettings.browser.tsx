import "../../index.css";

import {
  DEFAULT_THREAD_AUTO_NUDGE_SUMMARY,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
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

import { RemotePilotSettings } from "../../remotePilot/RemotePilotSettings";
import {
  createRemotePilotKey,
  type RemotePilotMessage,
  type RemotePilotRelay,
  type RemotePilotRelayOptions,
} from "../../remotePilot/relay";
import { useStore } from "../../store";

const mock = vi.hoisted(() => ({ createOffer: vi.fn(), checkAuthorization: vi.fn() }));
vi.mock("../../environments/primary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../environments/primary")>()),
  usePrimaryEnvironmentId: () => "remote-pilot-env",
}));
vi.mock("../../remotePilot/clubScope", () => ({
  bindClubPilotScope: () => ({
    checkAuthorization: mock.checkAuthorization,
    isScopeAvailable: () => true,
    observeScope: () => () => {},
    readActivity: () => ({ phase: "running", turnIdentity: "local-turn" }),
  }),
}));
vi.mock("../../remotePilot/relay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../remotePilot/relay")>()),
  createRemotePilotOffer: mock.createOffer,
}));

it("starts the pilot by explicit owner action, verifies the peer, and opens the selected conversation only after local review", async () => {
  const code = "1234-5678-90ab-cdef-1234-5678";
  const environmentId = EnvironmentId.make("remote-pilot-env");
  const threadId = ThreadId.make("remote-pilot-thread");
  const now = new Date().toISOString();
  useStore.getState().syncServerShellSnapshot(
    {
      snapshotSequence: 1,
      projects: [],
      updatedAt: now,
      threads: [
        {
          id: threadId,
          projectId: ProjectId.make("remote-pilot-project"),
          title: "Example conversation",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          latestTurn: null,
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
        },
      ],
    },
    environmentId,
  );
  mock.checkAuthorization.mockResolvedValue({
    role: "owner",
    method: "browser-session-cookie",
    expiresAt: Date.now() + 60_000,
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
    }),
    confirmPairing: vi.fn((value: string) => value === code),
    send: vi.fn<(message: RemotePilotMessage) => boolean>(() => true),
    close: vi.fn(),
  } satisfies RemotePilotRelay;
  mock.createOffer.mockImplementation(async (nextOptions: RemotePilotRelayOptions) => {
    options = nextOptions;
    return { relay, offer: "test-offer" };
  });

  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: "/settings/connections",
    component: () => <RemotePilotSettings isOwner />,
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
    expect(mock.checkAuthorization).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Open remote pilot" }).click();
    await page.getByRole("button", { name: "Share a conversation" }).click();
    await page.getByLabelText("Conversation to share").selectOptions(threadId);
    await page.getByRole("button", { name: "Create offer" }).click();
    await expect.element(page.getByLabelText("Offer to share")).toHaveValue("test-offer");
    await page.getByLabelText("Answer from the other device").fill("test-answer");
    await page.getByRole("button", { name: "Use answer" }).click();
    await page.getByLabelText("Code from the other device").fill("invalid-code");
    await page.getByRole("button", { name: "Confirm pairing" }).click();
    await expect.element(page.getByText(/verification codes do not match/)).toBeVisible();
    expect(relay.send).not.toHaveBeenCalled();
    await page.getByLabelText("Code from the other device").fill(code);
    await page.getByRole("button", { name: "Confirm pairing" }).click();
    await expect.element(page.getByText("Waiting for the direct connection.")).toBeVisible();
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
    await page.getByRole("button", { name: "Review in conversation" }).click();
    await expect.element(page.getByText("Local conversation review")).toBeVisible();
    expect(router.state.location.pathname).toBe(`/${environmentId}/${threadId}`);
    expect(relay.close).toHaveBeenCalledOnce();
  } finally {
    await screen.unmount();
    useStore.getState().removeEnvironmentState(environmentId);
  }
});
