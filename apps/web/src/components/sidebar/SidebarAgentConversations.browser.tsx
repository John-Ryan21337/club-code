import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AgentConversationSummary,
  type EnvironmentApi,
  type GetThreadAgentConversationsInput,
  type GetThreadAgentConversationsResult,
} from "@cafecode/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import type { SidebarThreadSummary } from "../../types";
import { SidebarAgentConversations } from "./SidebarAgentConversations";
import "../../index.css";

const createdAt = "2026-12-12T12:00:00.000Z";
const parent: SidebarThreadSummary = {
  id: ThreadId.make("agent-groups-ui-parent"),
  projectId: ProjectId.make("agent-groups-ui-project"),
  environmentId: EnvironmentId.make("agent-groups-ui-environment"),
  title: "Parent conversation",
  interactionMode: "default",
  session: null,
  createdAt,
  archivedAt: null,
  latestTurn: null,
  branch: null,
  worktreePath: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};
const child: AgentConversationSummary = {
  id: "agent-child",
  activityId: "agent-creation",
  provider: "codex",
  label: "Reviewer",
  startedAt: createdAt,
  turnId: null,
};

afterEach(() => {
  __resetEnvironmentApiOverridesForTests();
});

it("opens a scoped agent conversation and keeps a name edit after remount", async () => {
  const getThreadAgentConversations = vi.fn(
    async (input: GetThreadAgentConversationsInput): Promise<GetThreadAgentConversationsResult> =>
      input.child
        ? {
            kind: "detail",
            entries: [
              {
                id: "agent-reply",
                kind: "reply",
                text: "The child checked the test results.",
                createdAt,
              },
            ],
            nextBefore: null,
          }
        : { kind: "list", children: [child], nextBefore: null },
  );
  __setEnvironmentApiOverrideForTests(parent.environmentId, {
    orchestration: { getThreadAgentConversations },
  } as unknown as EnvironmentApi);

  function mount() {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <ul>
          <SidebarAgentConversations thread={parent} />
        </ul>
      </QueryClientProvider>,
    );
  }

  const first = await mount();
  await page.getByRole("button", { name: "Agent conversations" }).click();
  await page.getByRole("button", { name: "Reviewer" }).click();
  await expect.element(page.getByText("The child checked the test results.")).toBeVisible();
  expect(getThreadAgentConversations).toHaveBeenCalledWith({
    projectId: parent.projectId,
    threadId: parent.id,
    child: { provider: "codex", id: child.id, activityId: child.activityId },
  });
  await page.getByRole("textbox", { name: "Display name" }).fill("My reviewer");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect.element(page.getByRole("button", { name: "My reviewer" })).toBeVisible();
  await first.unmount();

  await mount();
  await page.getByRole("button", { name: "Agent conversations" }).click();
  await page.getByRole("button", { name: "My reviewer" }).click();
  await page.getByRole("button", { name: "Reset name" }).click();
  await page.getByRole("button", { name: "Save name" }).click();
  await expect.element(page.getByRole("button", { name: "Reviewer" })).toBeVisible();
});
