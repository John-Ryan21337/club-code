// Production CSS is part of the behavior under test because row height depends on it.
import "../index.css";

import {
  DEFAULT_AMBIENT_EXPERIENCE_CAPABILITIES,
  DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
  type ClientOrchestrationCommand,
  EventId,
  type DesktopBridge,
  ORCHESTRATION_WS_METHODS,
  EnvironmentId,
  type DesktopSourceUpdateState,
  ManualFollowUpId,
  type MessageId,
  type OrchestrationReadModel,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerConfig,
  type ServerProjectSystemTelemetryResult,
  type ServerLifecycleWelcomePayload,
  type ThreadAutoNudgeConfig,
  type ThreadId,
  TurnId,
  WS_METHODS,
  OrchestrationSessionStatus,
  DEFAULT_SERVER_SETTINGS,
  ServerConfig as ServerConfigSchema,
} from "@cafecode/contracts";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpResponse, http, ws } from "msw";
import { setupWorker } from "msw/browser";
import { page } from "vitest/browser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { useCommandPaletteStore } from "../commandPaletteStore";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore, DraftId } from "../composerDraftStore";
import { __resetEnvironmentApiOverridesForTests } from "../environmentApi";
import { readBrowserClientSettings, writeBrowserClientSettings } from "../clientPersistenceStorage";
import { isMacPlatform } from "../lib/utils";
import { resetSourceControlDiscoveryStateForTests } from "../lib/sourceControlDiscoveryState";
import { __resetLocalApiForTests } from "../localApi";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { getServerConfig } from "../rpc/serverState";
import { getRouter } from "../router";
import { deriveLogicalProjectKeyFromSettings } from "../logicalProject";
import { settingsProfileLibraryStore } from "../settingsProfiles";
import { selectBootstrapCompleteForActiveEnvironment, useStore } from "../store";
import { useUiStateStore } from "../uiStateStore";
import { createAuthenticatedSessionHandlers } from "../../test/authHttpHandlers";
import { BrowserWsRpcHarness, type NormalizedWsRpcRequestBody } from "../../test/wsRpcHarness";

import { DEFAULT_CLIENT_SETTINGS } from "@cafecode/contracts/settings";
import { replaceClientSettingsSnapshot } from "../hooks/clientSettingsState";
import { UiLocalizationProvider } from "../uiLocalization";
import { __resetAutoNudgeTurnLedgerForTests } from "../autoNudger";
import {
  AUTO_NUDGE_SUPPRESSION_STORAGE_KEY,
  __resetConfirmedAutoNudgeArmingForTests,
  getConfirmedAutoNudgeArming,
} from "../confirmedAutoNudgeArming";
import {
  resetSavedEnvironmentRegistryStoreForTests,
  useSavedEnvironmentRegistryStore,
  waitForSavedEnvironmentRegistryHydration,
} from "../environments/runtime";
import { __setComposerVideoReferenceCreatorForTests } from "../composerVideoReference";

const createVideoReferenceStub = vi.fn();
vi.mock("../lib/gitStatusState", () => ({
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  refreshGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

const THREAD_ID = "thread-browser-test" as ThreadId;
const THREAD_TITLE = "Browser test thread";
const ARCHIVED_SECONDARY_THREAD_ID = "thread-secondary-project-archived" as ThreadId;
const PROJECT_ID = "project-1" as ProjectId;
const SECOND_PROJECT_ID = "project-2" as ProjectId;
const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF = scopeThreadRef(LOCAL_ENVIRONMENT_ID, THREAD_ID);
const THREAD_KEY = scopedThreadKey(THREAD_REF);
const UUID_ROUTE_RE = /^\/draft\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROJECT_DRAFT_KEY = `${LOCAL_ENVIRONMENT_ID}:${PROJECT_ID}`;
const PROJECT_LOGICAL_KEY = deriveLogicalProjectKeyFromSettings(
  {
    environmentId: LOCAL_ENVIRONMENT_ID,
    id: PROJECT_ID,
    cwd: "/repo/project",
    repositoryIdentity: null,
  },
  {
    sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingOverrides,
  },
);
const NOW_ISO = "2026-03-04T12:00:00.000Z";
const BASE_TIME_MS = Date.parse(NOW_ISO);
const ATTACHMENT_SVG = "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'></svg>";
const ADD_PROJECT_SUBMENU_PLACEHOLDER = "Enter path (e.g. ~/projects/my-app)";

interface TestFixture {
  snapshot: OrchestrationReadModel;
  serverConfig: ServerConfig;
  welcome: ServerLifecycleWelcomePayload;
}

let fixture: TestFixture;
const rpcHarness = new BrowserWsRpcHarness();
const wsRequests = rpcHarness.requests;
let customWsRpcResolver: ((body: NormalizedWsRpcRequestBody) => unknown | undefined) | null = null;
const wsLink = ws.link(/ws(s)?:\/\/.*/);
const encodeServerConfig = Schema.encodeSync(ServerConfigSchema);

interface ViewportSpec {
  name: string;
  width: number;
  height: number;
  textTolerancePx: number;
  attachmentTolerancePx: number;
}

const DEFAULT_VIEWPORT: ViewportSpec = {
  name: "desktop",
  width: 960,
  height: 1_100,
  textTolerancePx: 44,
  attachmentTolerancePx: 56,
};
const WIDE_FOOTER_VIEWPORT: ViewportSpec = {
  name: "wide-footer",
  width: 1_400,
  height: 1_100,
  textTolerancePx: 44,
  attachmentTolerancePx: 56,
};
const COMPACT_FOOTER_VIEWPORT: ViewportSpec = {
  name: "compact-footer",
  width: 430,
  height: 932,
  textTolerancePx: 56,
  attachmentTolerancePx: 56,
};

interface MountedChatView {
  [Symbol.asyncDispose]: () => Promise<void>;
  cleanup: () => Promise<void>;
  setViewport: (viewport: ViewportSpec) => Promise<void>;
  setContainerSize: (viewport: Pick<ViewportSpec, "width" | "height">) => Promise<void>;
  router: ReturnType<typeof getRouter>;
}

function isoAt(offsetSeconds: number): string {
  return new Date(BASE_TIME_MS + offsetSeconds * 1_000).toISOString();
}

function createBaseServerConfig(): ServerConfig {
  return {
    environment: {
      environmentId: EnvironmentId.make("environment-local"),
      label: "Local environment",
      platform: { os: "darwin" as const, arch: "arm64" as const },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
      sessionCookieName: "t3_session",
    },
    cwd: "/repo/project",
    keybindingsConfigPath: "/repo/project/.t3code-keybindings.json",
    systemPromptPath: "/repo/project/.t3code-system-prompt.md",
    keybindings: [],
    issues: [],
    providers: [
      {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        enabled: true,
        installed: true,
        version: "0.116.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: NOW_ISO,
        models: [],
        slashCommands: [],
        skills: [],
      },
    ],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/repo/project/.t3/logs",
      localTracingEnabled: true,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
    },
    // This harness exercises the thread-automation controls in many focused
    // cases. Keep them explicitly visible here even though the product default
    // is hidden; the layout suite separately proves the default-off chrome.
    clientSettings: {
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompleted: true,
      showComposerThreadAutomationControls: true,
    },
    ambientExperienceCapabilities: DEFAULT_AMBIENT_EXPERIENCE_CAPABILITIES,
  };
}

function createUserMessage(options: {
  id: MessageId;
  text: string;
  offsetSeconds: number;
  attachments?: Array<{
    type: "image";
    id: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
  }>;
}) {
  return {
    id: options.id,
    role: "user" as const,
    text: options.text,
    ...(options.attachments ? { attachments: options.attachments } : {}),
    turnId: null,
    streaming: false,
    createdAt: isoAt(options.offsetSeconds),
    updatedAt: isoAt(options.offsetSeconds + 1),
  };
}

function createAssistantMessage(options: { id: MessageId; text: string; offsetSeconds: number }) {
  return {
    id: options.id,
    role: "assistant" as const,
    text: options.text,
    turnId: null,
    streaming: false,
    createdAt: isoAt(options.offsetSeconds),
    updatedAt: isoAt(options.offsetSeconds + 1),
  };
}

function createSnapshotForTargetUser(options: {
  targetMessageId: MessageId;
  targetText: string;
  targetAttachmentCount?: number;
  sessionStatus?: OrchestrationSessionStatus;
  provider?: "codex" | "claudeAgent";
  runtimeMode?: RuntimeMode;
}): OrchestrationReadModel {
  const provider = ProviderDriverKind.make(options.provider ?? "codex");
  const instanceId = ProviderInstanceId.make(options.provider ?? "codex");
  const model = provider === "claudeAgent" ? "claude-opus-4-8" : "gpt-5";
  const runtimeMode = options.runtimeMode ?? "full-access";
  const messages: Array<OrchestrationReadModel["threads"][number]["messages"][number]> = [];

  for (let index = 0; index < 22; index += 1) {
    const isTarget = index === 3;
    const userId = `msg-user-${index}` as MessageId;
    const assistantId = `msg-assistant-${index}` as MessageId;
    const attachments =
      isTarget && (options.targetAttachmentCount ?? 0) > 0
        ? Array.from({ length: options.targetAttachmentCount ?? 0 }, (_, attachmentIndex) => ({
            type: "image" as const,
            id: `attachment-${attachmentIndex + 1}`,
            name: `attachment-${attachmentIndex + 1}.png`,
            mimeType: "image/png",
            sizeBytes: 128,
            previewUrl: `/attachments/attachment-${attachmentIndex + 1}`,
          }))
        : undefined;

    messages.push(
      createUserMessage({
        id: isTarget ? options.targetMessageId : userId,
        text: isTarget ? options.targetText : `filler user message ${index}`,
        offsetSeconds: messages.length * 3,
        ...(attachments ? { attachments } : {}),
      }),
    );
    messages.push(
      createAssistantMessage({
        id: assistantId,
        text: `assistant filler ${index}`,
        offsetSeconds: messages.length * 3,
      }),
    );
  }

  return {
    snapshotSequence: 1,
    projects: [
      {
        id: PROJECT_ID,
        title: "Project",
        workspaceRoot: "/repo/project",
        additionalWorkspaceRoots: [],
        defaultModelSelection: {
          instanceId,
          model,
        },
        scripts: [],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    threads: [
      {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: THREAD_TITLE,
        modelSelection: {
          instanceId,
          model,
        },
        interactionMode: "default",
        runtimeMode,
        branch: "main",
        worktreePath: null,
        latestTurn: null,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        archivedAt: null,
        deletedAt: null,
        autoNudge: DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        manualFollowUps: [],
        messages,
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        session: {
          threadId: THREAD_ID,
          status: options.sessionStatus ?? "ready",
          providerName: provider,
          runtimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW_ISO,
        },
      },
    ],
    updatedAt: NOW_ISO,
  };
}

function buildFixture(snapshot: OrchestrationReadModel): TestFixture {
  return {
    snapshot,
    serverConfig: createBaseServerConfig(),
    welcome: {
      environment: {
        environmentId: EnvironmentId.make("environment-local"),
        label: "Local environment",
        platform: { os: "darwin" as const, arch: "arm64" as const },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      },
      cwd: "/repo/project",
      projectName: "Project",
      bootstrapProjectId: PROJECT_ID,
      bootstrapThreadId: THREAD_ID,
    },
  };
}

function addThreadToSnapshot(
  snapshot: OrchestrationReadModel,
  threadId: ThreadId,
): OrchestrationReadModel {
  return {
    ...snapshot,
    snapshotSequence: snapshot.snapshotSequence + 1,
    threads: [
      ...snapshot.threads,
      {
        id: threadId,
        projectId: PROJECT_ID,
        title: "New thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
        },
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: "main",
        worktreePath: null,
        latestTurn: null,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        archivedAt: null,
        deletedAt: null,
        autoNudge: DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        manualFollowUps: [],
        messages: [],
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW_ISO,
        },
      },
    ],
  };
}

function setThreadAutoNudgeConfig(
  snapshot: OrchestrationReadModel,
  threadId: ThreadId,
  autoNudge: ThreadAutoNudgeConfig,
): OrchestrationReadModel {
  return {
    ...snapshot,
    snapshotSequence: snapshot.snapshotSequence + 1,
    threads: snapshot.threads.map((thread) =>
      thread.id === threadId ? { ...thread, autoNudge } : thread,
    ),
  };
}

function toShellThread(thread: OrchestrationReadModel["threads"][number]) {
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    latestTurn: thread.latestTurn,
    autoNudge: {
      authorityRevision: thread.autoNudge.authorityRevision,
      mode: thread.autoNudge.mode,
      backgroundContinuation: thread.autoNudge.backgroundContinuation,
      maxRounds: thread.autoNudge.maxRounds,
      armedAt: thread.autoNudge.armedAt,
      baselineSettledTurnId: thread.autoNudge.baselineSettledTurnId,
      lastDispatchedSettledTurnId: thread.autoNudge.lastDispatchedSettledTurnId,
      roundsDispatched: thread.autoNudge.roundsDispatched,
      lastDispatchedAt: thread.autoNudge.lastDispatchedAt,
    },
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt: thread.archivedAt,
    session: thread.session,
    latestUserMessageAt:
      thread.messages.findLast((message) => message.role === "user")?.createdAt ?? null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  };
}

function toShellSnapshot(snapshot: OrchestrationReadModel) {
  return {
    snapshotSequence: snapshot.snapshotSequence,
    projects: snapshot.projects.map((project) => ({
      id: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity ?? null,
      defaultModelSelection: project.defaultModelSelection,
      scripts: project.scripts,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    })),
    threads: snapshot.threads.map(toShellThread),
    updatedAt: snapshot.updatedAt,
  };
}

function updateThreadSessionInSnapshot(
  snapshot: OrchestrationReadModel,
  threadId: ThreadId,
  session: OrchestrationReadModel["threads"][number]["session"],
): OrchestrationReadModel {
  return {
    ...snapshot,
    snapshotSequence: snapshot.snapshotSequence + 1,
    threads: snapshot.threads.map((thread) =>
      thread.id === threadId
        ? {
            ...thread,
            session,
            updatedAt: NOW_ISO,
          }
        : thread,
    ),
  };
}

function sendShellThreadUpsert(
  threadId: ThreadId,
  options?: {
    readonly session?: OrchestrationReadModel["threads"][number]["session"];
  },
): void {
  const thread = fixture.snapshot.threads.find((entry) => entry.id === threadId);
  if (!thread) {
    throw new Error(`Expected thread ${threadId} in snapshot.`);
  }

  const shellThread =
    options?.session !== undefined
      ? toShellThread({ ...thread, session: options.session })
      : toShellThread(thread);
  rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
    kind: "thread-upserted",
    sequence: fixture.snapshot.snapshotSequence,
    thread: shellThread,
  });
}

async function waitForWsClient(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(
        wsRequests.some((request) => request._tag === ORCHESTRATION_WS_METHODS.subscribeShell),
      ).toBe(true);
      expect(
        wsRequests.some((request) => request._tag === WS_METHODS.subscribeServerLifecycle),
      ).toBe(true);
      expect(wsRequests.some((request) => request._tag === WS_METHODS.subscribeServerConfig)).toBe(
        true,
      );
    },
    { timeout: 8_000, interval: 16 },
  );
}

function threadRefFor(threadId: ThreadId) {
  return scopeThreadRef(LOCAL_ENVIRONMENT_ID, threadId);
}

function threadKeyFor(threadId: ThreadId): string {
  return scopedThreadKey(threadRefFor(threadId));
}

function composerDraftFor(target: string) {
  const { draftsByThreadKey } = useComposerDraftStore.getState();
  return draftsByThreadKey[target] ?? draftsByThreadKey[threadKeyFor(target as ThreadId)];
}

function draftIdFromPath(pathname: string) {
  const segments = pathname.split("/");
  const draftId = segments[segments.length - 1];
  if (!draftId) {
    throw new Error(`Expected thread path, received "${pathname}".`);
  }
  return DraftId.make(draftId);
}

function draftThreadIdFor(draftId: ReturnType<typeof draftIdFromPath>): ThreadId {
  const draftSession = useComposerDraftStore.getState().getDraftSession(draftId);
  if (!draftSession) {
    throw new Error(`Expected draft session for "${draftId}".`);
  }
  return draftSession.threadId;
}

function serverThreadPath(threadId: ThreadId): string {
  return `/${LOCAL_ENVIRONMENT_ID}/${threadId}`;
}

async function waitForAppBootstrap(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(getServerConfig()).not.toBeNull();
      expect(selectBootstrapCompleteForActiveEnvironment(useStore.getState())).toBe(true);
    },
    { timeout: 8_000, interval: 16 },
  );
}

async function materializePromotedDraftThreadViaDomainEvent(threadId: ThreadId): Promise<void> {
  await waitForWsClient();
  fixture.snapshot = addThreadToSnapshot(fixture.snapshot, threadId);
  fixture.snapshot = updateThreadSessionInSnapshot(fixture.snapshot, threadId, null);
  sendShellThreadUpsert(threadId, { session: null });
}

async function startPromotedServerThreadViaDomainEvent(threadId: ThreadId): Promise<void> {
  fixture.snapshot = updateThreadSessionInSnapshot(fixture.snapshot, threadId, {
    threadId,
    status: "running",
    providerName: "codex",
    runtimeMode: "full-access",
    activeTurnId: `turn-${threadId}` as TurnId,
    lastError: null,
    updatedAt: NOW_ISO,
  });
  sendShellThreadUpsert(threadId);
}

async function promoteDraftThreadViaDomainEvent(threadId: ThreadId): Promise<void> {
  await materializePromotedDraftThreadViaDomainEvent(threadId);
  await startPromotedServerThreadViaDomainEvent(threadId);
  await vi.waitFor(
    () => {
      expect(useComposerDraftStore.getState().draftThreadsByThreadKey[threadKeyFor(threadId)]).toBe(
        undefined,
      );
    },
    { timeout: 8_000, interval: 16 },
  );
}

function createDraftOnlySnapshot(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-draft-target" as MessageId,
    targetText: "draft thread",
  });
  return {
    ...snapshot,
    threads: [],
  };
}

function createProjectlessSnapshot(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-projectless-target" as MessageId,
    targetText: "projectless",
  });
  return {
    ...snapshot,
    projects: [],
    threads: [],
  };
}

function withProjectScripts(
  snapshot: OrchestrationReadModel,
  scripts: OrchestrationReadModel["projects"][number]["scripts"],
): OrchestrationReadModel {
  return {
    ...snapshot,
    projects: snapshot.projects.map((project) =>
      project.id === PROJECT_ID ? { ...project, scripts: Array.from(scripts) } : project,
    ),
  };
}

function setDraftThreadWithoutWorktree(): void {
  useComposerDraftStore.setState({
    draftThreadsByThreadKey: {
      [THREAD_KEY]: {
        threadId: THREAD_ID,
        environmentId: LOCAL_ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        logicalProjectKey: PROJECT_DRAFT_KEY,
        createdAt: NOW_ISO,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        envMode: "local",
      },
    },
    logicalProjectDraftThreadKeyByLogicalProjectKey: {
      [PROJECT_DRAFT_KEY]: THREAD_KEY,
    },
  });
}

function createSnapshotWithLongProposedPlan(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-plan-target" as MessageId,
    targetText: "plan thread",
  });
  const planMarkdown = [
    "# Ship plan mode follow-up",
    "",
    "- Step 1: capture the thread-open trace",
    "- Step 2: identify the main-thread bottleneck",
    "- Step 3: keep collapsed cards cheap",
    "- Step 4: render the full markdown only on demand",
    "- Step 5: preserve export and save actions",
    "- Step 6: add regression coverage",
    "- Step 7: verify route transitions stay responsive",
    "- Step 8: confirm no server-side work changed",
    "- Step 9: confirm short plans still render normally",
    "- Step 10: confirm long plans stay collapsed by default",
    "- Step 11: confirm preview text is still useful",
    "- Step 12: confirm plan follow-up flow still works",
    "- Step 13: confirm timeline virtualization still behaves",
    "- Step 14: confirm theme styling still looks correct",
    "- Step 15: confirm save dialog behavior is unchanged",
    "- Step 16: confirm download behavior is unchanged",
    "- Step 17: confirm code fences do not parse until expand",
    "- Step 18: confirm preview truncation ends cleanly",
    "- Step 19: confirm markdown links still open in editor after expand",
    "- Step 20: confirm deep hidden detail only appears after expand",
    "",
    "```ts",
    "export const hiddenPlanImplementationDetail = 'deep hidden detail only after expand';",
    "```",
  ].join("\n");

  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            proposedPlans: [
              {
                id: "plan-browser-test",
                turnId: null,
                planMarkdown,
                implementedAt: null,
                implementationThreadId: null,
                createdAt: isoAt(1_000),
                updatedAt: isoAt(1_001),
              },
            ],
            updatedAt: isoAt(1_001),
          })
        : thread,
    ),
  };
}

function createSnapshotWithSecondaryProject(options?: {
  includeSecondaryThread?: boolean;
  includeArchivedSecondaryThread?: boolean;
}): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-secondary-project-target" as MessageId,
    targetText: "secondary project",
  });
  const includeSecondaryThread = options?.includeSecondaryThread ?? true;
  const includeArchivedSecondaryThread = options?.includeArchivedSecondaryThread ?? true;
  const secondaryThreads: OrchestrationReadModel["threads"] = includeSecondaryThread
    ? [
        {
          id: "thread-secondary-project" as ThreadId,
          projectId: SECOND_PROJECT_ID,
          title: "Release checklist",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: "release/docs-portal",
          worktreePath: null,
          latestTurn: null,
          createdAt: isoAt(30),
          updatedAt: isoAt(31),
          deletedAt: null,
          messages: [],
          activities: [],
          proposedPlans: [],
          checkpoints: [],
          session: {
            threadId: "thread-secondary-project" as ThreadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: isoAt(31),
          },
          autoNudge: DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
          manualFollowUps: [],
          archivedAt: null,
        },
      ]
    : [];
  const archivedSecondaryThreads: OrchestrationReadModel["threads"] = includeArchivedSecondaryThread
    ? [
        {
          id: ARCHIVED_SECONDARY_THREAD_ID,
          projectId: SECOND_PROJECT_ID,
          title: "Archived Docs Notes",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: "release/docs-archive",
          worktreePath: null,
          latestTurn: null,
          createdAt: isoAt(24),
          updatedAt: isoAt(25),
          deletedAt: null,
          messages: [],
          activities: [],
          proposedPlans: [],
          checkpoints: [],
          session: {
            threadId: ARCHIVED_SECONDARY_THREAD_ID,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: isoAt(25),
          },
          autoNudge: DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
          manualFollowUps: [],
          archivedAt: isoAt(26),
        },
      ]
    : [];

  return {
    ...snapshot,
    projects: [
      ...snapshot.projects,
      {
        id: SECOND_PROJECT_ID,
        title: "Docs Portal",
        workspaceRoot: "/repo/clients/docs-portal",
        additionalWorkspaceRoots: [],
        defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        scripts: [],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    threads: [...snapshot.threads, ...secondaryThreads, ...archivedSecondaryThreads],
  };
}

function createSnapshotWithPendingUserInput(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-pending-input-target" as MessageId,
    targetText: "question thread",
  });

  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            interactionMode: "plan",
            activities: [
              {
                id: EventId.make("activity-user-input-requested"),
                tone: "info",
                kind: "user-input.requested",
                summary: "User input requested",
                payload: {
                  requestId: "req-browser-user-input",
                  questions: [
                    {
                      id: "scope",
                      header: "Scope",
                      question: "What should this change cover?",
                      options: [
                        {
                          label: "Tight",
                          description: "Touch only the footer layout logic.",
                        },
                        {
                          label: "Broad",
                          description: "Also adjust the related composer controls.",
                        },
                      ],
                    },
                    {
                      id: "risk",
                      header: "Risk",
                      question: "How aggressive should the imaginary plan be?",
                      options: [
                        {
                          label: "Conservative",
                          description: "Favor reliability and low-risk changes.",
                        },
                        {
                          label: "Balanced",
                          description: "Mix quick wins with one structural improvement.",
                        },
                      ],
                    },
                  ],
                },
                turnId: null,
                sequence: 1,
                createdAt: isoAt(1_000),
              },
            ],
            updatedAt: isoAt(1_000),
          })
        : thread,
    ),
  };
}

function createSnapshotWithPlanFollowUpPrompt(options?: {
  modelSelection?: { instanceId: ProviderInstanceId; model: string };
  planMarkdown?: string;
}): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-plan-follow-up-target" as MessageId,
    targetText: "plan follow-up thread",
  });
  const modelSelection = options?.modelSelection ?? {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5",
  };
  const planMarkdown =
    options?.planMarkdown ?? "# Follow-up plan\n\n- Keep the composer footer stable on resize.";

  return {
    ...snapshot,
    projects: snapshot.projects.map((project) =>
      project.id === PROJECT_ID ? { ...project, defaultModelSelection: modelSelection } : project,
    ),
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            modelSelection,
            interactionMode: "plan",
            latestTurn: {
              turnId: "turn-plan-follow-up" as TurnId,
              state: "completed",
              requestedAt: isoAt(1_000),
              startedAt: isoAt(1_001),
              completedAt: isoAt(1_010),
              assistantMessageId: null,
            },
            proposedPlans: [
              {
                id: "plan-follow-up-browser-test",
                turnId: "turn-plan-follow-up" as TurnId,
                planMarkdown,
                implementedAt: null,
                implementationThreadId: null,
                createdAt: isoAt(1_002),
                updatedAt: isoAt(1_003),
              },
            ],
            session: {
              ...thread.session,
              status: "ready",
              updatedAt: isoAt(1_010),
            },
            updatedAt: isoAt(1_010),
          })
        : thread,
    ),
  };
}

function resolveWsRpc(body: NormalizedWsRpcRequestBody): unknown {
  const customResult = customWsRpcResolver?.(body);
  if (customResult !== undefined) {
    return customResult;
  }
  const tag = body._tag;
  if (tag === WS_METHODS.serverGetConfig) {
    return encodeServerConfig(fixture.serverConfig);
  }
  if (tag === WS_METHODS.serverGetProjectSystemTelemetry) {
    const projectId = body.projectId as ProjectId;
    return {
      projectId,
      sampledAt: DateTime.makeUnsafe("2026-07-26T12:00:00.000Z"),
      minimumSampleIntervalMs: 3_000,
      platform: "linux",
      architecture: "x64",
      cpu: {
        status: "available",
        utilizationPercent: 25,
        logicalProcessorCount: 8,
        detail: null,
      },
      memory: {
        status: "available",
        totalBytes: 8 * 1024 ** 3,
        usedBytes: 4 * 1024 ** 3,
        availableBytes: 4 * 1024 ** 3,
        utilizationPercent: 50,
        detail: null,
      },
      network: {
        status: "available",
        receiveBytesPerSecond: 2 * 1024 ** 2,
        transmitBytesPerSecond: 512 * 1024,
        detail: null,
      },
      gpu: {
        status: "unavailable",
        adapters: [],
        reason: "unsupported",
        detail: "GPU telemetry is unavailable from this backend.",
      },
      projectVolume: {
        status: "available",
        totalBytes: 20 * 1024 ** 3,
        usedBytes: 12 * 1024 ** 3,
        availableBytes: 8 * 1024 ** 3,
        utilizationPercent: 60,
        projectVolumeOnly: true,
        detail: null,
      },
    } satisfies ServerProjectSystemTelemetryResult;
  }
  if (
    tag === WS_METHODS.hardwareLightingGetStatus ||
    tag === WS_METHODS.hardwareLightingRefresh ||
    tag === WS_METHODS.hardwareLightingApplyFrame
  ) {
    return {
      state: "disabled",
      adapter: "OpenRGB SDK (loopback)",
      detail: "Hardware lighting is disabled in browser tests.",
      protocolVersion: null,
      controllers: [],
      selectedControllerCount: 0,
      lastFrameAt: null,
      lastDisposition: tag === WS_METHODS.hardwareLightingApplyFrame ? "disabled" : null,
    };
  }
  if (tag === WS_METHODS.serverDiscoverSourceControl) {
    return {
      versionControlSystems: [],
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          executable: "gh",
          status: "available",
          version: Option.some("gh version 2.0.0"),
          installHint: "Install GitHub CLI.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("t3-oss"),
            host: Option.some("github.com"),
            detail: Option.none(),
          },
        },
        {
          kind: "gitlab",
          label: "GitLab",
          executable: "glab",
          status: "available",
          version: Option.some("glab version 1.0.0"),
          installHint: "Install GitLab CLI.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("t3-oss"),
            host: Option.some("gitlab.com"),
            detail: Option.none(),
          },
        },
        {
          kind: "bitbucket",
          label: "Bitbucket",
          executable: "Bitbucket REST API",
          status: "available",
          version: Option.none(),
          installHint: "Set Bitbucket API token environment variables.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("t3-oss"),
            host: Option.some("bitbucket.org"),
            detail: Option.none(),
          },
        },
        {
          kind: "azure-devops",
          label: "Azure DevOps",
          executable: "az",
          status: "available",
          version: Option.some("azure-cli 2.0.0"),
          installHint: "Install Azure CLI.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("t3-oss"),
            host: Option.some("dev.azure.com"),
            detail: Option.none(),
          },
        },
      ],
    };
  }
  if (tag === WS_METHODS.vcsListRefs) {
    return {
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 1,
      refs: [
        {
          name: "main",
          current: true,
          isDefault: true,
          worktreePath: null,
        },
      ],
    };
  }
  if (tag === WS_METHODS.projectsSearchEntries) {
    return {
      entries: [],
      truncated: false,
    };
  }
  if (tag === WS_METHODS.shellOpenInEditor) {
    return null;
  }
  return {};
}

const worker = setupWorker(
  wsLink.addEventListener("connection", ({ client }) => {
    void rpcHarness.connect(client);
    client.addEventListener("message", (event) => {
      const rawData = event.data;
      if (typeof rawData !== "string") return;
      void rpcHarness.onMessage(rawData);
    });
  }),
  ...createAuthenticatedSessionHandlers(() => fixture.serverConfig.auth),
  http.get("*/attachments/:attachmentId", () =>
    HttpResponse.text(ATTACHMENT_SVG, {
      headers: {
        "Content-Type": "image/svg+xml",
      },
    }),
  ),
  http.get("*/api/project-favicon", () => new HttpResponse(null, { status: 204 })),
);

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function waitForLayout(): Promise<void> {
  await nextFrame();
  await nextFrame();
  await nextFrame();
}

async function setViewport(viewport: ViewportSpec): Promise<void> {
  await page.viewport(viewport.width, viewport.height);
  await waitForLayout();
}

async function waitForProductionStyles(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      ).not.toBe("");
      expect(getComputedStyle(document.body).marginTop).toBe("0px");
    },
    {
      timeout: 4_000,
      interval: 16,
    },
  );
}

async function waitForElement<T extends Element>(
  query: () => T | null,
  errorMessage: string,
): Promise<T> {
  let element: T | null = null;
  await vi.waitFor(
    () => {
      element = query();
      expect(element, errorMessage).toBeTruthy();
    },
    {
      timeout: 8_000,
      interval: 16,
    },
  );
  if (!element) {
    throw new Error(errorMessage);
  }
  return element;
}

async function expandAutoNudgeControls(): Promise<void> {
  if (document.querySelector('button[aria-label="Collapse Auto Nudge controls"]')) {
    return;
  }
  const expand = await waitForElement(
    () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Expand Auto Nudge controls"]'),
    "Unable to find minimized Auto Nudge controls.",
  );
  expand.click();
  await waitForElement(
    () =>
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Collapse Auto Nudge controls"]',
      ),
    "Auto Nudge controls did not expand.",
  );
}

async function waitForURL(
  router: ReturnType<typeof getRouter>,
  predicate: (pathname: string) => boolean,
  errorMessage: string,
): Promise<string> {
  let pathname = "";
  await vi.waitFor(
    () => {
      pathname = router.state.location.pathname;
      expect(predicate(pathname), errorMessage).toBe(true);
    },
    { timeout: 8_000, interval: 16 },
  );
  return pathname;
}

async function waitForComposerEditor(): Promise<HTMLElement> {
  return waitForElement(
    () => document.querySelector<HTMLElement>('[contenteditable="true"]'),
    "Unable to find composer editor.",
  );
}

async function pressComposerKey(key: string): Promise<void> {
  const composerEditor = await waitForComposerEditor();
  composerEditor.focus();
  const keydownEvent = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  composerEditor.dispatchEvent(keydownEvent);
  if (keydownEvent.defaultPrevented) {
    await waitForLayout();
    return;
  }

  const beforeInputEvent = new InputEvent("beforeinput", {
    data: key,
    inputType: "insertText",
    bubbles: true,
    cancelable: true,
  });
  composerEditor.dispatchEvent(beforeInputEvent);
  if (beforeInputEvent.defaultPrevented) {
    await waitForLayout();
    return;
  }

  if (
    typeof document.execCommand === "function" &&
    document.execCommand("insertText", false, key)
  ) {
    await waitForLayout();
    return;
  }

  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    throw new Error("Unable to resolve composer selection for text input.");
  }
  const range = selection.getRangeAt(0);
  range.deleteContents();
  const textNode = document.createTextNode(key);
  range.insertNode(textNode);
  range.setStartAfter(textNode);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  composerEditor.dispatchEvent(
    new InputEvent("input", {
      data: key,
      inputType: "insertText",
      bubbles: true,
    }),
  );
  await waitForLayout();
}

async function pressComposerUndo(): Promise<void> {
  const composerEditor = await waitForComposerEditor();
  const useMetaForMod = isMacPlatform(navigator.platform);
  composerEditor.focus();
  composerEditor.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "z",
      metaKey: useMetaForMod,
      ctrlKey: !useMetaForMod,
      bubbles: true,
      cancelable: true,
    }),
  );
  await waitForLayout();
}

async function waitForComposerText(expectedText: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt ?? "").toBe(
        expectedText,
      );
    },
    { timeout: 8_000, interval: 16 },
  );
}

async function setComposerSelectionByTextOffsets(options: {
  start: number;
  end: number;
  direction?: "forward" | "backward";
}): Promise<void> {
  const composerEditor = await waitForComposerEditor();
  composerEditor.focus();
  const resolvePoint = (targetOffset: number) => {
    const traversedRef = { value: 0 };

    const visitNode = (node: Node): { node: Node; offset: number } | null => {
      if (node.nodeType === Node.TEXT_NODE) {
        const textLength = node.textContent?.length ?? 0;
        if (targetOffset <= traversedRef.value + textLength) {
          return {
            node,
            offset: Math.max(0, Math.min(targetOffset - traversedRef.value, textLength)),
          };
        }
        traversedRef.value += textLength;
        return null;
      }

      if (node instanceof HTMLBRElement) {
        const parent = node.parentNode;
        if (!parent) {
          return null;
        }
        const siblingIndex = Array.prototype.indexOf.call(parent.childNodes, node);
        if (targetOffset <= traversedRef.value) {
          return { node: parent, offset: siblingIndex };
        }
        if (targetOffset <= traversedRef.value + 1) {
          return { node: parent, offset: siblingIndex + 1 };
        }
        traversedRef.value += 1;
        return null;
      }

      if (node instanceof Element || node instanceof DocumentFragment) {
        for (const child of node.childNodes) {
          const point = visitNode(child);
          if (point) {
            return point;
          }
        }
      }

      return null;
    };

    return (
      visitNode(composerEditor) ?? {
        node: composerEditor,
        offset: composerEditor.childNodes.length,
      }
    );
  };

  const startPoint = resolvePoint(options.start);
  const endPoint = resolvePoint(options.end);
  const selection = window.getSelection();
  if (!selection) {
    throw new Error("Unable to resolve window selection.");
  }
  selection.removeAllRanges();

  if (options.direction === "backward" && "setBaseAndExtent" in selection) {
    selection.setBaseAndExtent(endPoint.node, endPoint.offset, startPoint.node, startPoint.offset);
    await waitForLayout();
    return;
  }

  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  selection.addRange(range);
  await waitForLayout();
}

async function selectAllComposerContent(): Promise<void> {
  const composerEditor = await waitForComposerEditor();
  composerEditor.focus();
  const selection = window.getSelection();
  if (!selection) {
    throw new Error("Unable to resolve window selection.");
  }
  selection.removeAllRanges();
  const range = document.createRange();
  range.selectNodeContents(composerEditor);
  selection.addRange(range);
  await waitForLayout();
}

async function waitForComposerMenuItem(itemId: string): Promise<HTMLElement> {
  return waitForElement(
    () => document.querySelector<HTMLElement>(`[data-composer-item-id="${itemId}"]`),
    `Unable to find composer menu item "${itemId}".`,
  );
}

const ON_SCREEN_KEYBOARD_MEDIA_QUERY = "(hover: none) and (pointer: coarse)";

/**
 * Force the touch/on-screen-keyboard media query to match so the composer
 * renders its mobile layout under headless Chromium (which reports a fine
 * pointer). Delegates every other query to the real matchMedia. Returns a
 * restore function.
 */
function forceOnScreenKeyboardMediaQuery(): () => void {
  const original = window.matchMedia.bind(window);
  window.matchMedia = ((query: string) => {
    if (query === ON_SCREEN_KEYBOARD_MEDIA_QUERY) {
      return {
        matches: true,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    }
    return original(query);
  }) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

async function waitForSendButton(): Promise<HTMLButtonElement> {
  return waitForElement(
    () => document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]'),
    "Unable to find send button.",
  );
}

function findComposerProviderModelPicker(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]');
}

function findButtonByText(text: string): HTMLButtonElement | null {
  return (Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === text,
  ) ?? null) as HTMLButtonElement | null;
}

async function waitForButtonByText(text: string): Promise<HTMLButtonElement> {
  return waitForElement(() => findButtonByText(text), `Unable to find "${text}" button.`);
}

function findButtonContainingText(text: string): HTMLButtonElement | null {
  return (Array.from(document.querySelectorAll("button")).find((button) =>
    button.textContent?.includes(text),
  ) ?? null) as HTMLButtonElement | null;
}

async function waitForButtonContainingText(text: string): Promise<HTMLButtonElement> {
  return waitForElement(
    () => findButtonContainingText(text),
    `Unable to find button containing "${text}".`,
  );
}

async function waitForSelectItemContainingText(text: string): Promise<HTMLElement> {
  return waitForElement(
    () =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')).find((item) =>
        item.textContent?.includes(text),
      ) ?? null,
    `Unable to find select item containing "${text}".`,
  );
}

async function expectComposerActionsContained(): Promise<void> {
  const footer = await waitForElement(
    () => document.querySelector<HTMLElement>('[data-chat-composer-footer="true"]'),
    "Unable to find composer footer.",
  );
  const actions = await waitForElement(
    () => document.querySelector<HTMLElement>('[data-chat-composer-actions="right"]'),
    "Unable to find composer actions container.",
  );

  await vi.waitFor(
    () => {
      const footerRect = footer.getBoundingClientRect();
      const actionButtons = Array.from(actions.querySelectorAll<HTMLButtonElement>("button"));
      expect(actionButtons.length).toBeGreaterThanOrEqual(1);

      const buttonRects = actionButtons.map((button) => button.getBoundingClientRect());
      const firstTop = buttonRects[0]?.top ?? 0;

      for (const rect of buttonRects) {
        expect(rect.right).toBeLessThanOrEqual(footerRect.right + 0.5);
        expect(rect.bottom).toBeLessThanOrEqual(footerRect.bottom + 0.5);
        expect(Math.abs(rect.top - firstTop)).toBeLessThanOrEqual(1.5);
      }
    },
    { timeout: 8_000, interval: 16 },
  );
}

async function waitForInteractionModeButton(
  expectedLabel: "Build" | "Plan" | "Manual" | "Accept edits" | "Auto",
): Promise<HTMLButtonElement> {
  return waitForElement(
    () =>
      Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === expectedLabel,
      ) as HTMLButtonElement | null,
    `Unable to find ${expectedLabel} interaction mode button.`,
  );
}

async function waitForServerConfigToApply(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(wsRequests.some((request) => request._tag === WS_METHODS.subscribeServerConfig)).toBe(
        true,
      );
    },
    { timeout: 8_000, interval: 16 },
  );
  await waitForLayout();
}

function dispatchChatNewShortcut(): void {
  const useMetaForMod = isMacPlatform(navigator.platform);
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "o",
      shiftKey: true,
      metaKey: useMetaForMod,
      ctrlKey: !useMetaForMod,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function releaseModShortcut(key?: string): void {
  window.dispatchEvent(
    new KeyboardEvent("keyup", {
      key: key ?? (isMacPlatform(navigator.platform) ? "Meta" : "Control"),
      metaKey: false,
      ctrlKey: false,
      bubbles: true,
      cancelable: true,
    }),
  );
}

async function triggerChatNewShortcutUntilPath(
  router: ReturnType<typeof getRouter>,
  predicate: (pathname: string) => boolean,
  errorMessage: string,
): Promise<string> {
  dispatchChatNewShortcut();
  await vi.waitFor(
    () => {
      expect(predicate(router.state.location.pathname), errorMessage).toBe(true);
    },
    { timeout: 8_000, interval: 16 },
  );
  return router.state.location.pathname;
}

async function openCommandPaletteFromTrigger(): Promise<void> {
  const trigger = page.getByTestId("command-palette-trigger");
  await expect.element(trigger).toBeInTheDocument();
  await trigger.click();
  await waitForElement(
    () => document.querySelector('[data-testid="command-palette"]'),
    "Command palette should have opened from the sidebar trigger.",
  );
}

async function waitForNewThreadShortcutLabel(): Promise<void> {
  const newThreadButton = page.getByTestId("new-thread-button");
  await expect.element(newThreadButton).toBeInTheDocument();
  await newThreadButton.hover();
  const shortcutLabel = isMacPlatform(navigator.platform)
    ? "New thread (⇧⌘O)"
    : "New thread (Ctrl+Shift+O)";
  await expect.element(page.getByText(shortcutLabel)).toBeInTheDocument();
}

async function waitForCommandPaletteShortcutLabel(): Promise<void> {
  await waitForElement(
    () => document.querySelector('[data-testid="command-palette-trigger"] kbd'),
    "Command palette shortcut label did not render.",
  );
}

async function waitForCommandPaletteInput(placeholder: string): Promise<HTMLInputElement> {
  return waitForElement(
    () => document.querySelector(`input[placeholder="${placeholder}"]`) as HTMLInputElement | null,
    `Command palette input with placeholder "${placeholder}" did not render.`,
  );
}

function getCommandPaletteLegendEntries(): string[] {
  const footer = document.querySelector('[data-slot="command-footer"]');
  if (!footer) {
    return [];
  }

  return Array.from(footer.querySelectorAll('[data-slot="kbd-group"]'))
    .map((group) =>
      Array.from(group.children)
        .map((child) => child.textContent?.trim() ?? "")
        .filter((value) => value.length > 0)
        .join(" "),
    )
    .filter((value) => value.length > 0);
}

async function dispatchInputKey(
  input: HTMLInputElement,
  init: Pick<KeyboardEventInit, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
): Promise<void> {
  input.focus();
  input.dispatchEvent(
    new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );
  await waitForLayout();
}

function createDesktopBridgeForChatViewTests(
  sourceUpdateState: DesktopSourceUpdateState,
): DesktopBridge {
  return {
    getAppBranding: () => null,
    getLocalEnvironmentBootstrap: () => null,
    getDebugEndpointState: async () => ({ enabled: false, url: null }),
    publishDebugSnapshot: async () => undefined,
    getClientSettings: async () => null,
    setClientSettings: async () => undefined,
    setPowerSaveBlockerState: async () => undefined,
    getSavedEnvironmentRegistry: async () => [],
    setSavedEnvironmentRegistry: async () => undefined,
    getSavedEnvironmentSecret: async () => null,
    setSavedEnvironmentSecret: async () => true,
    removeSavedEnvironmentSecret: async () => undefined,
    getServerExposureState: async () => ({
      mode: "local-only",
      httpsEnabled: true,
      endpointUrl: null,
      advertisedHost: null,
    }),
    setServerExposureMode: async () => ({
      mode: "local-only",
      httpsEnabled: true,
      endpointUrl: null,
      advertisedHost: null,
    }),
    setServerHttpsEnabled: async (httpsEnabled) => ({
      mode: "local-only",
      httpsEnabled,
      endpointUrl: null,
      advertisedHost: null,
    }),
    getAdvertisedEndpoints: async () => [],
    getWindowOpacityState: async () => ({
      supported: false,
      enabled: false,
      opacity: 0.9,
      effectiveOpacity: 1,
      reason: "unsupported-platform",
    }),
    setWindowOpacityPreference: async ({ opacity }) => ({
      supported: false,
      enabled: false,
      opacity,
      effectiveOpacity: 1,
      reason: "unsupported-platform",
    }),
    pickFolder: async () => null,
    getLocalMediaCapability: async () => ({
      available: false,
      engine: { label: "VLC", version: null, reason: "Unavailable in browser tests." },
    }),
    pickLocalMedia: async () => null,
    releaseLocalMedia: async () => false,
    openEmbeddedBrowser: async () => {
      throw new Error("openEmbeddedBrowser not implemented in ChatView browser test");
    },
    closeEmbeddedBrowser: async () => {
      throw new Error("closeEmbeddedBrowser not implemented in ChatView browser test");
    },
    setEmbeddedBrowserBounds: async () => {
      throw new Error("setEmbeddedBrowserBounds not implemented in ChatView browser test");
    },
    shareEmbeddedBrowser: async () => {
      throw new Error("shareEmbeddedBrowser not implemented in ChatView browser test");
    },
    navigateEmbeddedBrowser: async () => {
      throw new Error("navigateEmbeddedBrowser not implemented in ChatView browser test");
    },
    controlEmbeddedBrowserHistory: async () => {
      throw new Error("controlEmbeddedBrowserHistory not implemented in ChatView browser test");
    },
    snapshotEmbeddedBrowser: async () => null,
    clickEmbeddedBrowser: async () => {
      throw new Error("clickEmbeddedBrowser not implemented in ChatView browser test");
    },
    typeInEmbeddedBrowser: async () => {
      throw new Error("typeInEmbeddedBrowser not implemented in ChatView browser test");
    },
    onEmbeddedBrowserState: () => () => undefined,
    confirm: async () => true,
    setTheme: async () => undefined,
    showContextMenu: async () => null,
    openExternal: async () => true,
    openPath: async () => true,
    revealPath: async () => true,
    onMenuAction: () => () => undefined,
    getUpdateState: async () => {
      throw new Error("getUpdateState not implemented in ChatView browser test");
    },
    setUpdateChannel: async () => {
      throw new Error("setUpdateChannel not implemented in ChatView browser test");
    },
    checkForUpdate: async () => {
      throw new Error("checkForUpdate not implemented in ChatView browser test");
    },
    downloadUpdate: async () => {
      throw new Error("downloadUpdate not implemented in ChatView browser test");
    },
    installUpdate: async () => {
      throw new Error("installUpdate not implemented in ChatView browser test");
    },
    onUpdateState: () => () => undefined,
    getSourceUpdateState: vi.fn().mockResolvedValue(sourceUpdateState),
    checkSourceUpdate: vi.fn().mockResolvedValue(sourceUpdateState),
    onSourceUpdateState: vi.fn(() => () => undefined),
  };
}

async function mountChatView(options: {
  viewport: ViewportSpec;
  snapshot: OrchestrationReadModel;
  configureFixture?: (fixture: TestFixture) => void;
  resolveRpc?: (body: NormalizedWsRpcRequestBody) => unknown | undefined;
  initialPath?: string;
}): Promise<MountedChatView> {
  fixture = buildFixture(options.snapshot);
  options.configureFixture?.(fixture);
  customWsRpcResolver = options.resolveRpc ?? null;
  await setViewport(options.viewport);
  await waitForProductionStyles();

  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.top = "0";
  host.style.left = "0";
  host.style.width = "100vw";
  host.style.height = "100vh";
  host.style.display = "grid";
  host.style.overflow = "hidden";
  document.body.append(host);

  const router = getRouter(
    createMemoryHistory({
      initialEntries: [options.initialPath ?? `/${LOCAL_ENVIRONMENT_ID}/${THREAD_ID}`],
    }),
  );

  const screen = await render(
    // `main.tsx` wraps the app in `UiLocalizationProvider`, but this harness
    // did not, so every dual-language behavior was untestable here — which is
    // how a dual-language layout defect reached a release. Mirror the real
    // provider tree. English resolves to identity, so existing cases are
    // unaffected.
    <AppAtomRegistryProvider>
      <UiLocalizationProvider>
        <RouterProvider router={router} />
      </UiLocalizationProvider>
    </AppAtomRegistryProvider>,
    {
      container: host,
    },
  );

  await waitForWsClient();
  await waitForAppBootstrap();
  await waitForLayout();

  // The Atmosphere console has its own browser suite. Keep this full-app
  // fixture focused on ChatView behavior by closing the global default-open
  // panel before callers interact with controls beneath it.
  document
    .querySelector<HTMLButtonElement>('button[aria-label="Close atmosphere console"]')
    ?.click();
  await waitForLayout();

  const cleanup = async () => {
    customWsRpcResolver = null;
    await screen.unmount();
    host.remove();
    await waitForLayout();
  };

  return {
    [Symbol.asyncDispose]: cleanup,
    cleanup,
    setViewport: async (viewport: ViewportSpec) => {
      await setViewport(viewport);
      await waitForProductionStyles();
    },
    setContainerSize: async (viewport) => {
      host.style.width = `${viewport.width}px`;
      host.style.height = `${viewport.height}px`;
      await waitForLayout();
    },
    router,
  };
}

type ChatViewBrowserPart = "composer" | "navigation" | "layout";

const chatViewBrowserPart = (
  globalThis as typeof globalThis & {
    __CAFE_CHAT_VIEW_BROWSER_PART__?: ChatViewBrowserPart;
  }
).__CAFE_CHAT_VIEW_BROWSER_PART__;

if (!chatViewBrowserPart) {
  throw new Error("ChatView browser tests must be loaded through a part entrypoint.");
}

describe(`ChatView full app (${chatViewBrowserPart})`, () => {
  beforeAll(async () => {
    fixture = buildFixture(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-bootstrap" as MessageId,
        targetText: "bootstrap",
      }),
    );
    await worker.start({
      onUnhandledRequest: "bypass",
      quiet: true,
      serviceWorker: {
        url: "/mockServiceWorker.js",
      },
    });
  });

  afterAll(async () => {
    await rpcHarness.disconnect();
    await worker.stop();
  });

  beforeEach(async () => {
    createVideoReferenceStub.mockReset();
    createVideoReferenceStub.mockImplementation(async (file: File) => ({
      contactSheet: new File([new Uint8Array([0xff, 0xd8, 0xff])], "rain-video-reference.jpg", {
        type: "image/jpeg",
      }),
      analysis: {
        sourceName: file.name,
        mimeType: file.type || "video/webm",
        sizeBytes: file.size,
        durationSeconds: 6,
        width: 1280,
        height: 720,
        sampleTimestampsSeconds: [0.05, 3, 5.95],
        meanFrameDelta: 0.08,
        loopSimilarity: 0.92,
        motionClass: "moderate" as const,
        palette: ["#00e000", "#002000"],
        audioAnalyzed: false as const,
      },
    }));
    __setComposerVideoReferenceCreatorForTests(createVideoReferenceStub);
    await rpcHarness.reset({
      resolveUnary: resolveWsRpc,
      getInitialStreamValues: (request) => {
        if (request._tag === WS_METHODS.subscribeServerLifecycle) {
          return [
            {
              version: 1,
              sequence: 1,
              type: "welcome",
              payload: fixture.welcome,
            },
          ];
        }
        if (request._tag === WS_METHODS.subscribeServerConfig) {
          return [
            {
              version: 1,
              type: "snapshot",
              config: encodeServerConfig(fixture.serverConfig),
            },
          ];
        }
        if (request._tag === ORCHESTRATION_WS_METHODS.subscribeShell) {
          return [
            {
              kind: "snapshot",
              snapshot: toShellSnapshot(fixture.snapshot),
            },
          ];
        }
        if (request._tag === ORCHESTRATION_WS_METHODS.subscribeThread) {
          const thread = fixture.snapshot.threads.find((entry) => entry.id === request.threadId);
          return thread
            ? [
                {
                  kind: "snapshot",
                  snapshot: {
                    snapshotSequence: fixture.snapshot.snapshotSequence,
                    thread,
                  },
                },
              ]
            : [];
        }
        return [];
      },
    });
    await __resetLocalApiForTests();
    resetSourceControlDiscoveryStateForTests();
    await setViewport(DEFAULT_VIEWPORT);
    localStorage.clear();
    sessionStorage.clear();
    settingsProfileLibraryStore.resetForTests();
    __resetAutoNudgeTurnLedgerForTests({ clearSessionStorage: true });
    __resetConfirmedAutoNudgeArmingForTests({ clearStorage: true });
    document.body.innerHTML = "";
    wsRequests.length = 0;
    customWsRpcResolver = null;
    __resetEnvironmentApiOverridesForTests();
    Reflect.deleteProperty(window, "desktopBridge");
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
    useCommandPaletteStore.setState({
      open: false,
      openIntent: null,
    });
    useStore.setState({
      activeEnvironmentId: null,
      environmentStateById: {},
    });
    useUiStateStore.setState({
      projectExpandedById: {},
      projectOrder: [],
      threadLastVisitedAtById: {},
      threadPlanSidebarOpenById: {},
      threadRightPanelTabById: {},
      threadWorkflowNodeExpandedById: {},
    });
  });

  afterEach(() => {
    __setComposerVideoReferenceCreatorForTests(null);
    customWsRpcResolver = null;
    document.body.innerHTML = "";
  });

  if (chatViewBrowserPart === "composer") {
    it("sends selected-agent research instructions and resets the real composer", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "research-agent" as MessageId,
          targetText: "Existing discussion",
        }),
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: fixture.snapshot.snapshotSequence + 1 }
            : undefined,
      });
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Compare public battery research");
        await waitForLayout();
        await page.getByRole("button", { name: "Deep research", exact: true }).click();
        await page.getByRole("button", { name: "Use selected agent", exact: true }).click();
        (await waitForSendButton()).click();
        await vi.waitFor(() => {
          const command = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          );
          expect(JSON.stringify(command)).toContain("Compare public battery research");
          expect(JSON.stringify(command)).toContain("wait for my answers");
        });
        await expect
          .element(page.getByRole("button", { name: "Deep research", exact: true }))
          .toHaveAttribute("aria-pressed", "false");
      } finally {
        await mounted.cleanup();
      }
    });

    it("submits API research into scope review and resets the real composer without starting an agent", async () => {
      const actions: Array<{ action: string }> = [];
      worker.use(
        http.post("*/api/research", async ({ request }) => {
          const body = (await request.json()) as {
            action: string;
            id: string;
            scope: string;
            prompt: string;
          };
          actions.push(body);
          return HttpResponse.json({
            configured: true,
            jobs:
              body.action === "prepare"
                ? [
                    {
                      id: body.id,
                      scope: body.scope,
                      prompt: body.prompt,
                      createdAt: new Date().toISOString(),
                      status: "draft",
                    },
                  ]
                : [],
          });
        }),
      );
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "research-topic" as MessageId,
          targetText: "Existing discussion",
        }),
      });
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Compare public battery research");
        await waitForLayout();
        await page.getByRole("button", { name: "Deep research", exact: true }).click();
        await page.getByRole("button", { name: "Use OpenAI API", exact: true }).click();
        (await waitForSendButton()).click();
        await expect
          .element(page.getByRole("dialog", { name: "OpenAI API research" }))
          .toBeVisible();
        await vi.waitFor(() => expect(composerDraftFor(THREAD_KEY)?.prompt ?? "").toBe(""));
        expect(actions.some((action) => action.action === "prepare")).toBe(true);
        expect(actions.some((action) => action.action === "start")).toBe(false);
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ),
        ).toBe(false);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect
          .element(page.getByRole("button", { name: "Deep research", exact: true }))
          .toHaveAttribute("aria-pressed", "false");
      } finally {
        await mounted.cleanup();
        worker.resetHandlers();
      }
    });

    it("renders locked single-environment mobile run context as a static workspace label", async () => {
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-mobile-locked-workspace" as MessageId,
          targetText: "locked mobile workspace",
        }),
      });

      try {
        await waitForElement(
          () =>
            Array.from(document.querySelectorAll<HTMLElement>("span")).find(
              (element) => element.textContent?.trim() === "Local checkout",
            ) ?? null,
          "Unable to find static mobile workspace label.",
        );

        expect(findButtonByText("Local checkout")).toBeNull();
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps dismiss-only composer banners aligned on mobile", async () => {
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-mobile-version-banner" as MessageId,
          targetText: "mobile version banner",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            environment: {
              ...nextFixture.serverConfig.environment,
              serverVersion: "9.9.9",
            },
          };
        },
      });

      try {
        const banner = await waitForElement(
          () =>
            Array.from(document.querySelectorAll<HTMLElement>('[data-slot="alert"]')).find(
              (element) => element.textContent?.includes("Client and server versions differ"),
            ) ?? null,
          "Unable to find version mismatch banner.",
        );
        const title = banner.querySelector<HTMLElement>('[data-slot="alert-title"]');
        const description = banner.querySelector<HTMLElement>('[data-slot="alert-description"]');
        const dismissButton = banner.querySelector<HTMLButtonElement>(
          'button[aria-label="Dismiss version mismatch warning"]',
        );

        expect(title).toBeTruthy();
        expect(description).toBeTruthy();
        expect(dismissButton).toBeTruthy();
        expect(dismissButton!.getBoundingClientRect().top).toBeLessThan(
          description!.getBoundingClientRect().top,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("re-expands the bootstrap project using its logical key", async () => {
      useUiStateStore.setState({
        projectExpandedById: {
          [PROJECT_LOGICAL_KEY]: false,
        },
        projectOrder: [PROJECT_LOGICAL_KEY],
        threadLastVisitedAtById: {},
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-bootstrap-project-expand" as MessageId,
          targetText: "bootstrap project expand",
        }),
      });

      try {
        await vi.waitFor(
          () => {
            expect(useUiStateStore.getState().projectExpandedById[PROJECT_LOGICAL_KEY]).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows an explicit empty state for projects without threads in the sidebar", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
      });

      try {
        await expect.element(page.getByText("No threads yet")).toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not render local editor open controls for draft threads", async () => {
      setDraftThreadWithoutWorktree();

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            availableEditors: ["vscode"],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        const hasOpenButton = Array.from(document.querySelectorAll("button")).some(
          (button) => button.textContent?.trim() === "Open",
        );
        const hasOpenPickerButton =
          document.querySelector('button[aria-label="Copy options"]') !== null;

        expect(hasOpenButton).toBe(false);
        expect(hasOpenPickerButton).toBe(false);
        expect(wsRequests.some((request) => request._tag === WS_METHODS.shellOpenInEditor)).toBe(
          false,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows a passive source update badge before the Open button when the tracked branch is behind", async () => {
      setDraftThreadWithoutWorktree();
      const sourceUpdateState: DesktopSourceUpdateState = {
        status: "behind",
        branch: "dev",
        trackedBranch: "dev",
        runtimeHash: "1111111111111111111111111111111111111111",
        localHash: "1111111111111111111111111111111111111111",
        remoteHash: "2222222222222222222222222222222222222222",
        mergeBaseHash: "1111111111111111111111111111111111111111",
        dirty: false,
        checkedAt: "2026-06-02T00:00:00.000Z",
        message: null,
      };
      window.desktopBridge = createDesktopBridgeForChatViewTests(sourceUpdateState);

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            availableEditors: ["vscode"],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        const updateBadge = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("[data-slot='badge']")).find(
              (element) => element.textContent?.trim() === "Newer dev",
            ) as HTMLElement | null,
          "Unable to find passive source update badge.",
        );
        expect(updateBadge.getAttribute("title")).toContain("Newer origin/dev commit available");
        await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-chat-view-header="true"] button[aria-label="Copy options"]',
            ),
          "Unable to find desktop open project picker.",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows a passive rebuild badge when the checkout hash differs from the running build", async () => {
      setDraftThreadWithoutWorktree();
      const sourceUpdateState: DesktopSourceUpdateState = {
        status: "current",
        branch: "dev",
        trackedBranch: "dev",
        runtimeHash: "1111111111111111111111111111111111111111",
        localHash: "2222222222222222222222222222222222222222",
        remoteHash: "2222222222222222222222222222222222222222",
        mergeBaseHash: "2222222222222222222222222222222222222222",
        dirty: false,
        checkedAt: "2026-06-02T00:00:00.000Z",
        message: "This checkout is current with origin.",
      };
      window.desktopBridge = createDesktopBridgeForChatViewTests(sourceUpdateState);

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            availableEditors: ["vscode"],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        const updateBadge = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("[data-slot='badge']")).find(
              (element) => element.textContent?.trim() === "Rebuild to apply (dev)",
            ) as HTMLElement | null,
          "Unable to find passive rebuild badge.",
        );
        expect(updateBadge.getAttribute("title")).toContain("Rebuild and restart to apply dev");
      } finally {
        await mounted.cleanup();
      }
    });

    it("lets the server own setup after preparing a pull request worktree thread", async () => {
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [THREAD_KEY]: {
            threadId: THREAD_ID,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: PROJECT_DRAFT_KEY,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
          },
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {
          [PROJECT_DRAFT_KEY]: THREAD_KEY,
        },
      });

      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: withProjectScripts(createDraftOnlySnapshot(), [
          {
            id: "setup",
            name: "Setup",
            command: "yarn install --immutable",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ]),
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.gitResolvePullRequest) {
            return {
              pullRequest: {
                number: 1359,
                title: "Add thread archiving and settings navigation",
                url: "https://github.com/cafeai/cafe-code/pull/1359",
                baseBranch: "main",
                headBranch: "archive-settings-overhaul",
                state: "open",
              },
            };
          }
          if (body._tag === WS_METHODS.gitPreparePullRequestThread) {
            return {
              pullRequest: {
                number: 1359,
                title: "Add thread archiving and settings navigation",
                url: "https://github.com/cafeai/cafe-code/pull/1359",
                baseBranch: "main",
                headBranch: "archive-settings-overhaul",
                state: "open",
              },
              branch: "archive-settings-overhaul",
              worktreePath: "/repo/worktrees/pr-1359",
            };
          }
          return undefined;
        },
      });

      try {
        const branchButton = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("button")).find(
              (button) => button.textContent?.trim() === "main",
            ) as HTMLButtonElement | null,
          "Unable to find branch selector button.",
        );
        branchButton.click();

        const branchInput = await waitForElement(
          () => document.querySelector<HTMLInputElement>('input[placeholder="Search refs..."]'),
          "Unable to find ref search input.",
        );
        branchInput.focus();
        await page.getByPlaceholder("Search refs...").fill("1359");

        const checkoutItem = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("span")).find(
              (element) => element.textContent?.trim() === "Checkout pull request",
            ) as HTMLSpanElement | null,
          "Unable to find checkout pull request option.",
        );
        checkoutItem.click();

        const worktreeButton = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("button")).find(
              (button) => button.textContent?.trim() === "Worktree",
            ) as HTMLButtonElement | null,
          "Unable to find Worktree button.",
        );
        worktreeButton.click();

        await vi.waitFor(
          () => {
            const prepareRequest = wsRequests.find(
              (request) => request._tag === WS_METHODS.gitPreparePullRequestThread,
            );
            expect(prepareRequest).toMatchObject({
              _tag: WS_METHODS.gitPreparePullRequestThread,
              cwd: "/repo/project",
              reference: "1359",
              mode: "worktree",
              threadId: THREAD_ID,
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("sends bootstrap turn-starts and waits for server setup on first-send worktree drafts", async () => {
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [THREAD_KEY]: {
            threadId: THREAD_ID,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: PROJECT_DRAFT_KEY,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            envMode: "worktree",
          },
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {
          [PROJECT_DRAFT_KEY]: THREAD_KEY,
        },
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: withProjectScripts(createDraftOnlySnapshot(), [
          {
            id: "setup",
            name: "Setup",
            command: "yarn install --immutable",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ]),
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
        await waitForLayout();

        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
            ) as
              | {
                  _tag: string;
                  type?: string;
                  bootstrap?: {
                    createThread?: { projectId?: string };
                    prepareWorktree?: { projectCwd?: string; baseBranch?: string; branch?: string };
                    runSetupScript?: boolean;
                  };
                }
              | undefined;
            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "thread.turn.start",
              bootstrap: {
                createThread: {
                  projectId: PROJECT_ID,
                },
                prepareWorktree: {
                  projectCwd: "/repo/project",
                  baseBranch: "main",
                  branch: expect.stringMatching(/^cafecode\/[0-9a-f]{8}$/),
                },
                runSetupScript: true,
              },
            });
          },
          { timeout: 8_000, interval: 16 },
        );

        expect(wsRequests.some((request) => request._tag === WS_METHODS.vcsCreateWorktree)).toBe(
          false,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps custom provider instance ids when bootstrapping a local draft thread", async () => {
      setDraftThreadWithoutWorktree();
      const openRouterInstanceId = ProviderInstanceId.make("claude_openrouter");
      const openRouterSelection = createModelSelection(openRouterInstanceId, "openai/gpt-5.5");
      useComposerDraftStore.getState().setModelSelection(THREAD_REF, openRouterSelection);

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              ...nextFixture.serverConfig.providers,
              {
                driver: ProviderDriverKind.make("claudeAgent"),
                instanceId: ProviderInstanceId.make("claudeAgent"),
                enabled: true,
                installed: true,
                version: "2.1.117",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "claude-opus-4-7",
                    name: "Claude Opus 4.7",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
              },
              {
                driver: ProviderDriverKind.make("claudeAgent"),
                instanceId: openRouterInstanceId,
                displayName: "Claude OpenRouter",
                enabled: true,
                installed: true,
                version: "2.1.117",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "claude-opus-4-7",
                    name: "Claude Opus 4.7",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
            settings: {
              ...nextFixture.serverConfig.settings,
              providerInstances: {
                ...nextFixture.serverConfig.settings.providerInstances,
                [openRouterInstanceId]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  displayName: "Claude OpenRouter",
                  config: { customModels: ["openai/gpt-5.5"] },
                },
              },
            },
          };
        },
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Hello there");
        await waitForLayout();

        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            const turnStartRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.turn.start",
            ) as
              | {
                  modelSelection?: { instanceId?: string; model?: string };
                  bootstrap?: {
                    createThread?: {
                      modelSelection?: { instanceId?: string; model?: string };
                    };
                  };
                }
              | undefined;

            expect(turnStartRequest?.modelSelection).toMatchObject({
              instanceId: openRouterInstanceId,
              model: "openai/gpt-5.5",
            });
            expect(turnStartRequest?.bootstrap?.createThread?.modelSelection).toMatchObject({
              instanceId: openRouterInstanceId,
              model: "openai/gpt-5.5",
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("dispatches Sol Ultra from the exact custom Codex instance", async () => {
      setDraftThreadWithoutWorktree();
      const zkmInstanceId = ProviderInstanceId.make("codex_codex_astrea_zkm");
      const solModel = {
        slug: "gpt-5.6-sol",
        name: "GPT-5.6-Sol",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select" as const,
              currentValue: "low",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "ultra", label: "Ultra" },
              ],
            },
          ],
        }),
      };

      // Reproduce the historical failure shape: the default Codex bucket has
      // Low while the selected custom account explicitly has Ultra. Reading
      // traits through the driver-kind key would send Low for the ZKM turn.
      useComposerDraftStore
        .getState()
        .setModelSelection(
          THREAD_REF,
          createModelSelection(ProviderInstanceId.make("codex"), solModel.slug, [
            { id: "reasoningEffort", value: "low" },
          ]),
        );
      useComposerDraftStore
        .getState()
        .setModelSelection(
          THREAD_REF,
          createModelSelection(zkmInstanceId, solModel.slug, [
            { id: "reasoningEffort", value: "ultra" },
          ]),
        );

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              ...nextFixture.serverConfig.providers,
              {
                driver: ProviderDriverKind.make("codex"),
                instanceId: zkmInstanceId,
                displayName: "Codex Astrea ZKM",
                enabled: true,
                installed: true,
                version: "0.144.6",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [solModel],
                slashCommands: [],
                skills: [],
              },
            ],
            settings: {
              ...nextFixture.serverConfig.settings,
              providerInstances: {
                ...nextFixture.serverConfig.settings.providerInstances,
                [zkmInstanceId]: {
                  driver: ProviderDriverKind.make("codex"),
                  displayName: "Codex Astrea ZKM",
                },
              },
            },
          };
        },
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this turn on Ultra");
        await waitForLayout();

        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            const turnStartRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.turn.start",
            ) as
              | {
                  modelSelection?: {
                    instanceId?: string;
                    model?: string;
                    options?: ReadonlyArray<{ id?: string; value?: string | boolean }>;
                  };
                }
              | undefined;

            expect(turnStartRequest?.modelSelection).toMatchObject({
              instanceId: zkmInstanceId,
              model: "gpt-5.6-sol",
              options: expect.arrayContaining([{ id: "reasoningEffort", value: "ultra" }]),
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("sends Persistent reasoning from the primary composer on the selected Codex instance", async () => {
      setDraftThreadWithoutWorktree();
      const defaultCodexInstanceId = ProviderInstanceId.make("codex");
      const astraInstanceId = ProviderInstanceId.make("codex_work");
      const astraModel = {
        slug: "gpt-6.3-astra",
        name: "GPT-6.3-Astra",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              currentValue: "low",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "high", label: "High" },
                { id: "persistent", label: "Persistent" },
              ],
            },
          ],
        }),
      };
      const defaultSelection = createModelSelection(defaultCodexInstanceId, "gpt-5", [
        { id: "reasoningEffort", value: "low" },
      ]);
      const persistentSelection = createModelSelection(astraInstanceId, astraModel.slug, [
        { id: "reasoningEffort", value: "persistent" },
      ]);
      const drafts = useComposerDraftStore.getState();
      drafts.setModelSelection(THREAD_REF, defaultSelection);
      drafts.setModelSelection(THREAD_REF, createModelSelection(astraInstanceId, astraModel.slug));

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              ...nextFixture.serverConfig.providers,
              {
                driver: ProviderDriverKind.make("codex"),
                instanceId: astraInstanceId,
                displayName: "Codex Work",
                enabled: true,
                installed: true,
                version: "0.177.3",
                status: "ready",
                auth: { status: "authenticated" },
                paidUsagePolicy: "blocked",
                checkedAt: NOW_ISO,
                models: [astraModel],
                slashCommands: [],
                skills: [],
              },
            ],
            settings: {
              ...nextFixture.serverConfig.settings,
              providerInstances: {
                ...nextFixture.serverConfig.settings.providerInstances,
                [astraInstanceId]: {
                  driver: ProviderDriverKind.make("codex"),
                  displayName: "Codex Work",
                },
              },
            },
          };
        },
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return { sequence: fixture.snapshot.snapshotSequence + 1 };
          }
          return undefined;
        },
      });

      try {
        const prompt = "Continue the long-running task";
        const composerForm = await waitForElement(
          () => document.querySelector('[data-chat-composer-form="true"]'),
          "Missing primary composer",
        );
        const composer = page.elementLocator(composerForm);
        const editor = composer.getByTestId("composer-editor");
        const traits = page.elementLocator(
          await waitForElement(
            () => composerForm.querySelector('[data-chat-provider-traits="true"]'),
            "Missing reasoning traits",
          ),
        );
        const persistent = composer.getByRole("button", {
          name: "Persistent reasoning",
          exact: true,
        });
        const standard = page.elementLocator(
          await waitForElement(
            () => composerForm.querySelector('[data-composer-fast-mode="blocked"]'),
            "Missing paid usage indicator",
          ),
        );
        await editor.fill(prompt);
        await waitForComposerText(prompt);
        await expect.element(standard).toHaveTextContent("Standard");
        await expect.element(traits).toHaveTextContent("High");
        await expect
          .element(persistent, { timeout: 5_000 })
          .toHaveAttribute("data-composer-persistent-mode");
        await expect.element(persistent).toHaveAttribute("aria-pressed", "false");

        await persistent.click();
        await expect.element(persistent).toHaveAttribute("aria-pressed", "true");
        await expect.element(traits).toHaveTextContent("Persistent");
        await expect.element(editor).toHaveTextContent(prompt);
        await expect.element(standard).toHaveTextContent("Standard");

        await persistent.click();
        await expect.element(persistent).toHaveAttribute("aria-pressed", "false");
        await expect.element(traits).toHaveTextContent("High");

        await traits.click();
        await page.getByRole("menuitemradio", { name: "Persistent", exact: true }).click();
        await expect.element(persistent).toHaveAttribute("aria-pressed", "true");
        await traits.click();
        await page.getByRole("menuitemradio", { name: "High (default)", exact: true }).click();
        await expect.element(persistent).toHaveAttribute("aria-pressed", "false");
        await persistent.click();
        await expect.element(persistent).toHaveAttribute("aria-pressed", "true");
        await waitForComposerText(prompt);

        await vi.waitFor(() => {
          const persisted = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "null");
          expect(persisted).toMatchObject({
            state: {
              draftsByThreadKey: {
                [THREAD_KEY]: {
                  prompt,
                  modelSelectionByProvider: {
                    [defaultCodexInstanceId]: defaultSelection,
                    [astraInstanceId]: persistentSelection,
                  },
                },
              },
            },
          });
        });

        await composer.getByRole("button", { name: "Send message", exact: true }).click();

        await vi.waitFor(
          () => {
            const turnStartRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.turn.start",
            );
            expect(turnStartRequest).toMatchObject({
              threadId: THREAD_ID,
              message: { role: "user", text: prompt },
              bootstrap: { createThread: { modelSelection: persistentSelection } },
            });
            expect(turnStartRequest?.modelSelection).toEqual(persistentSelection);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps new-worktree mode on empty server threads and bootstraps the first send", async () => {
      const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
          ),
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.vcsListRefs) {
            return {
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: 1,
              refs: [
                {
                  name: "main",
                  current: true,
                  isDefault: true,
                  worktreePath: null,
                },
              ],
            };
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        (await waitForButtonByText("Current checkout")).click();
        await page.getByText("New worktree", { exact: true }).click();

        await vi.waitFor(
          () => {
            expect(findButtonByText("New worktree")).toBeTruthy();
          },
          { timeout: 8_000, interval: 16 },
        );

        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
        await waitForLayout();

        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            const turnStartRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.turn.start",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  bootstrap?: {
                    createThread?: { projectId?: string };
                    prepareWorktree?: { projectCwd?: string; baseBranch?: string; branch?: string };
                    runSetupScript?: boolean;
                  };
                }
              | undefined;

            expect(turnStartRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "thread.turn.start",
              bootstrap: {
                prepareWorktree: {
                  projectCwd: "/repo/project",
                  baseBranch: "main",
                  branch: expect.stringMatching(/^cafecode\/[0-9a-f]{8}$/),
                },
                runSetupScript: true,
              },
            });
            expect(turnStartRequest?.bootstrap?.createThread).toBeUndefined();
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("updates the selected worktree base branch on empty server threads", async () => {
      const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
          ),
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.vcsListRefs) {
            return {
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: 2,
              refs: [
                {
                  name: "main",
                  current: true,
                  isDefault: true,
                  worktreePath: null,
                },
                {
                  name: "release/next",
                  current: false,
                  isDefault: false,
                  worktreePath: null,
                },
              ],
            };
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        (await waitForButtonByText("Current checkout")).click();
        await page.getByText("New worktree", { exact: true }).click();
        await page.getByText("From main", { exact: true }).click();
        await page.getByText("release/next", { exact: true }).click();

        await vi.waitFor(
          () => {
            expect(findButtonByText("From release/next")).toBeTruthy();
          },
          { timeout: 8_000, interval: 16 },
        );

        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
        await waitForLayout();

        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            const turnStartRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.turn.start",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  bootstrap?: {
                    prepareWorktree?: { baseBranch?: string };
                  };
                }
              | undefined;

            expect(turnStartRequest?.bootstrap?.prepareWorktree?.baseBranch).toBe("release/next");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("clears pending worktree overrides when switching empty server threads", async () => {
      const secondThreadId = "thread-browser-test-second" as ThreadId;
      const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
      const snapshotWithSecondThread = addThreadToSnapshot(snapshot, secondThreadId);
      const snapshotWithTwoThreads = {
        ...snapshotWithSecondThread,
        threads: snapshotWithSecondThread.threads.map((thread) => {
          if (thread.id === THREAD_ID) {
            return Object.assign({}, thread, { session: null, title: "Thread alpha" });
          }
          if (thread.id === secondThreadId) {
            return Object.assign({}, thread, { session: null, title: "Thread beta" });
          }
          return thread;
        }),
      };
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWithTwoThreads,
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.vcsListRefs) {
            return {
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: 2,
              refs: [
                {
                  name: "main",
                  current: true,
                  isDefault: true,
                  worktreePath: null,
                },
                {
                  name: "release/next",
                  current: false,
                  isDefault: false,
                  worktreePath: null,
                },
              ],
            };
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        (await waitForButtonByText("Current checkout")).click();
        await page.getByText("New worktree", { exact: true }).click();
        await page.getByText("From main", { exact: true }).click();
        await page.getByText("release/next", { exact: true }).click();

        await vi.waitFor(
          () => {
            expect(findButtonByText("From release/next")).toBeTruthy();
          },
          { timeout: 8_000, interval: 16 },
        );

        await mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: secondThreadId,
          },
        });

        await waitForURL(
          mounted.router,
          (path) => path === serverThreadPath(secondThreadId),
          "Route should switch to the second empty server thread.",
        );

        await vi.waitFor(
          () => {
            expect(findButtonByText("Current checkout")).toBeTruthy();
            expect(findButtonByText("From release/next")).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );

        (await waitForButtonByText("Current checkout")).click();
        await page.getByText("New worktree", { exact: true }).click();

        await vi.waitFor(
          () => {
            expect(findButtonByText("From main")).toBeTruthy();
            expect(findButtonByText("From release/next")).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps follow-up entry available while bootstrap dispatch is in flight", async () => {
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [THREAD_KEY]: {
            threadId: THREAD_ID,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: PROJECT_DRAFT_KEY,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            envMode: "worktree",
          },
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {
          [PROJECT_DRAFT_KEY]: THREAD_KEY,
        },
      });

      let resolveDispatch!: (value: { sequence: number }) => void;
      const dispatchPromise = new Promise<{ sequence: number }>((resolve) => {
        resolveDispatch = resolve;
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: withProjectScripts(createDraftOnlySnapshot(), [
          {
            id: "setup",
            name: "Setup",
            command: "yarn install --immutable",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ]),
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return dispatchPromise;
          }
          return undefined;
        },
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
        await waitForLayout();

        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
              ),
            ).toBe(true);
            expect(document.querySelector('button[aria-label="Queue message"]')).toBeTruthy();
            expect(document.querySelector('button[aria-label="Preparing worktree"]')).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        resolveDispatch({ sequence: fixture.snapshot.snapshotSequence + 1 });
        await mounted.cleanup();
      }
    });

    it("preserves composer focus through a send handoff", async () => {
      let resolveDispatch!: (value: { sequence: number }) => void;
      let dispatchResolved = false;
      const dispatchPromise = new Promise<{ sequence: number }>((resolve) => {
        resolveDispatch = resolve;
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-focus-after-send" as MessageId,
          targetText: "focus after send target",
        }),
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return dispatchPromise;
          }
          return undefined;
        },
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep the composer focused");
        await waitForLayout();

        const editor = await waitForComposerEditor();
        editor.focus();
        await waitForLayout();
        expect(document.activeElement).toBe(editor);

        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
              ),
            ).toBe(true);
            expect(document.querySelector('button[aria-label="Queue message"]')).toBeTruthy();
            const currentEditor = document.querySelector<HTMLElement>(
              '[data-testid="composer-editor"]',
            );
            expect(currentEditor?.getAttribute("contenteditable")).toBe("true");
            expect(document.activeElement).toBe(currentEditor);
          },
          { timeout: 8_000, interval: 16 },
        );

        const acknowledgedTurnId = "turn-focus-after-send" as TurnId;
        const baseThread = fixture.snapshot.threads[0]!;
        const baseSession = baseThread.session!;
        const acknowledgedThread: OrchestrationReadModel["threads"][number] = {
          ...baseThread,
          latestTurn: {
            turnId: acknowledgedTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...baseSession,
            status: "running" as const,
            activeTurnId: acknowledgedTurnId,
            updatedAt: isoAt(1_001),
          },
          updatedAt: isoAt(1_001),
        };
        fixture.snapshot = {
          ...fixture.snapshot,
          snapshotSequence: fixture.snapshot.snapshotSequence + 1,
          threads: [acknowledgedThread],
        };
        dispatchResolved = true;
        resolveDispatch({ sequence: fixture.snapshot.snapshotSequence });
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: {
            snapshotSequence: fixture.snapshot.snapshotSequence,
            thread: acknowledgedThread,
          },
        });

        await vi.waitFor(
          () => {
            const currentEditor = document.querySelector<HTMLElement>(
              '[data-testid="composer-editor"]',
            );
            expect(currentEditor?.getAttribute("contenteditable")).toBe("true");
            expect(document.activeElement).toBe(currentEditor);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        if (!dispatchResolved) {
          resolveDispatch({ sequence: fixture.snapshot.snapshotSequence + 1 });
        }
        await mounted.cleanup();
      }
    });

    it("defaults the composer picker to all files and attaches an image", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-attach-image" as MessageId,
          targetText: "attach image target",
        }),
      });

      try {
        await waitForComposerEditor();

        const attachButton = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-chat-composer-form="true"] button[aria-label="Attach files"]',
            ),
          "Unable to find composer attach-files button.",
        );
        const cameraButton = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-chat-composer-form="true"] button[aria-label="Open camera"]',
            ),
          "Unable to find composer camera button.",
        );
        expect(attachButton.nextElementSibling).toBe(cameraButton);

        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();
        // Omitting an accept filter makes the native picker open on "All
        // files" instead of forcing users to switch away from Images for .txt.
        expect(fileInput!.accept).toBe("");
        expect(fileInput!.multiple).toBe(true);
        const systemCameraInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-camera-input="true"]',
        );
        expect(systemCameraInput).toBeTruthy();
        expect(systemCameraInput!.accept).toBe("image/*");
        expect(systemCameraInput!.getAttribute("capture")).toBe("environment");
        expect(systemCameraInput!.multiple).toBe(false);

        // In insecure/unsupported web contexts the same click must synchronously
        // open the dedicated native-camera input while user activation is live.
        const mediaDevicesDescriptor = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
        const originalSystemCameraClick = systemCameraInput!.click.bind(systemCameraInput!);
        let systemCameraPickerOpened = false;
        try {
          Object.defineProperty(navigator, "mediaDevices", {
            configurable: true,
            value: undefined,
          });
          systemCameraInput!.click = () => {
            systemCameraPickerOpened = true;
          };
          cameraButton.click();
          expect(systemCameraPickerOpened).toBe(true);
        } finally {
          systemCameraInput!.click = originalSystemCameraClick;
          if (mediaDevicesDescriptor) {
            Object.defineProperty(navigator, "mediaDevices", mediaDevicesDescriptor);
          } else {
            Reflect.deleteProperty(navigator, "mediaDevices");
          }
        }

        // Tapping the button forwards to the hidden file input's native picker.
        let pickerOpened = false;
        const originalClick = fileInput!.click.bind(fileInput!);
        fileInput!.click = () => {
          pickerOpened = true;
        };
        attachButton.click();
        expect(pickerOpened).toBe(true);
        fileInput!.click = originalClick;

        // Simulate the user choosing a file from the native picker.
        const transfer = new DataTransfer();
        transfer.items.add(
          new File([new Uint8Array([1, 2, 3, 4])], "diagram.png", { type: "image/png" }),
        );
        fileInput!.files = transfer.files;
        fileInput!.dispatchEvent(new Event("change", { bubbles: true }));

        // The chosen image shows up in the composer preview strip.
        await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>('button[aria-label="Preview diagram.png"]'),
          "Unable to find attached image preview.",
        );
        await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>('button[aria-label="Remove diagram.png"]'),
          "Unable to find attached image remove control.",
        );

        // The declarative system-camera fallback is isolated from the
        // paperclip's image+text picker but feeds the exact same validated
        // attachment/preview path.
        const capturedTransfer = new DataTransfer();
        capturedTransfer.items.add(
          new File([new Uint8Array([5, 6, 7, 8])], "camera-fallback.jpg", {
            type: "image/jpeg",
          }),
        );
        systemCameraInput!.files = capturedTransfer.files;
        systemCameraInput!.dispatchEvent(new Event("change", { bubbles: true }));
        await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              'button[aria-label="Preview camera-fallback.jpg"]',
            ),
          "Unable to find the system-camera fallback preview.",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps a native camera result on the thread that opened the picker", async () => {
      const secondThreadId = "thread-camera-target-second" as ThreadId;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: addThreadToSnapshot(
          createSnapshotForTargetUser({
            targetMessageId: "msg-user-camera-target" as MessageId,
            targetText: "camera target",
          }),
          secondThreadId,
        ),
      });

      const mediaDevicesDescriptor = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
      try {
        await waitForComposerEditor();
        const cameraButton = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-chat-composer-form="true"] button[aria-label="Open camera"]',
            ),
          "Unable to find composer camera button.",
        );
        const systemCameraInput = await waitForElement(
          () =>
            document.querySelector<HTMLInputElement>('[data-chat-composer-camera-input="true"]'),
          "Unable to find native camera input.",
        );
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: undefined,
        });
        const originalClick = systemCameraInput.click.bind(systemCameraInput);
        systemCameraInput.click = () => undefined;
        cameraButton.click();
        systemCameraInput.click = originalClick;

        await mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: secondThreadId,
          },
        });
        await waitForURL(
          mounted.router,
          (path) => path === serverThreadPath(secondThreadId),
          "Route should switch while the native camera is open.",
        );

        const transfer = new DataTransfer();
        transfer.items.add(
          new File([new Uint8Array([9, 8, 7, 6])], "pinned-camera.jpg", {
            type: "image/jpeg",
          }),
        );
        systemCameraInput.files = transfer.files;
        systemCameraInput.dispatchEvent(new Event("change", { bubbles: true }));

        await vi.waitFor(() => {
          expect(
            useComposerDraftStore
              .getState()
              .getComposerDraft(THREAD_REF)
              ?.images.map((image) => image.name),
          ).toContain("pinned-camera.jpg");
          expect(
            useComposerDraftStore
              .getState()
              .getComposerDraft(threadRefFor(secondThreadId))
              ?.images.map((image) => image.name) ?? [],
          ).not.toContain("pinned-camera.jpg");
        });
        expect(document.querySelector('button[aria-label="Preview pinned-camera.jpg"]')).toBeNull();

        await mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: THREAD_ID,
          },
        });
        await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              'button[aria-label="Preview pinned-camera.jpg"]',
            ),
          "Unable to find camera attachment on its originating thread.",
        );
      } finally {
        if (mediaDevicesDescriptor) {
          Object.defineProperty(navigator, "mediaDevices", mediaDevicesDescriptor);
        } else {
          Reflect.deleteProperty(navigator, "mediaDevices");
        }
        await mounted.cleanup();
      }
    });

    it("adds a selected .txt file to the message as bounded visible text", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-attach-text" as MessageId,
          targetText: "attach text target",
        }),
      });

      try {
        await waitForComposerEditor();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Play this queue");
        await waitForComposerText("Play this queue");

        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();
        expect(fileInput!.accept).toBe("");

        const transfer = new DataTransfer();
        transfer.items.add(
          new File(["https://youtu.be/first\nhttps://youtu.be/second"], "youtube-queue.txt", {
            // Windows/Electron can leave a selected .txt file's MIME type
            // empty, so extension recognition is part of the real path.
            type: "",
          }),
        );
        fileInput!.files = transfer.files;
        fileInput!.dispatchEvent(new Event("change", { bubbles: true }));

        await new Promise((resolve) => window.setTimeout(resolve, 250));
        expect(document.body.textContent).toContain("Text file added to this message");
        await waitForComposerText(
          [
            "Play this queue",
            "",
            "[Attached text file: youtube-queue.txt]",
            "https://youtu.be/first",
            "https://youtu.be/second",
            "[End attached text file: youtube-queue.txt]",
          ].join("\n"),
        );
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          [
            "Play this queue",
            "",
            "[Attached text file: youtube-queue.txt]",
            "https://youtu.be/first",
            "https://youtu.be/second",
            "[End attached text file: youtube-queue.txt]",
          ].join("\n"),
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("turns a selected WebM into a local visual reference without retaining the raw video", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-attach-video" as MessageId,
          targetText: "attach video target",
        }),
      });

      try {
        await waitForComposerEditor();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Recreate this falling effect");
        await waitForComposerText("Recreate this falling effect");

        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();
        const video = new File([new Uint8Array([1, 2, 3])], "rain-loop.webm", {
          type: "video/webm",
        });
        const transfer = new DataTransfer();
        transfer.items.add(video);
        fileInput!.files = transfer.files;
        fileInput!.dispatchEvent(new Event("change", { bubbles: true }));

        await vi.waitFor(
          () =>
            expect(document.body.textContent).toContain("Video reference added to this message"),
          { timeout: 8_000, interval: 16 },
        );
        await vi.waitFor(
          () =>
            expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toContain(
              "EffectRecreationSpec v1",
            ),
          { timeout: 8_000, interval: 16 },
        );

        const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
        expect(createVideoReferenceStub).toHaveBeenCalledOnce();
        expect(createVideoReferenceStub).toHaveBeenCalledWith(video);
        expect(draft?.prompt).toContain("Audio analyzed: no");
        expect(draft?.prompt).toContain("WebGL2 acceleration");
        expect(draft?.images.map((image) => image.name)).toEqual(["rain-video-reference.jpg"]);
        expect(draft?.images.some((image) => image.name.endsWith(".webm"))).toBe(false);
        expect(
          document.querySelector('button[aria-label="Preview rain-video-reference.jpg"]'),
        ).toBeTruthy();
      } finally {
        await mounted.cleanup();
      }
    });

    it("preserves typing that lands while a selected text file is being read", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-attach-text-race" as MessageId,
          targetText: "attach text race target",
        }),
      });

      try {
        await waitForComposerEditor();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Before choosing");
        await waitForComposerText("Before choosing");

        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();
        const transfer = new DataTransfer();
        transfer.items.add(new File(["from the file"], "slow.txt", { type: "text/plain" }));
        fileInput!.files = transfer.files;
        fileInput!.dispatchEvent(new Event("change", { bubbles: true }));

        // FileReader completes asynchronously. A real keystroke/store update in
        // this gap must be the base for the attachment, not be overwritten by
        // the prompt snapshot from picker time.
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Typed after choosing");

        const expected = [
          "Typed after choosing",
          "",
          "[Attached text file: slow.txt]",
          "from the file",
          "[End attached text file: slow.txt]",
        ].join("\n");
        await waitForComposerText(expected);
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          expected,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("adds .txt files from paste and drop through the same persisted prompt path", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-paste-drop-text" as MessageId,
          targetText: "paste drop text target",
        }),
      });

      try {
        const editor = await waitForComposerEditor();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Sources");
        await waitForComposerText("Sources");

        const pasteTransfer = new DataTransfer();
        pasteTransfer.items.add(new File(["pasted text"], "pasted.txt", { type: "" }));
        const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteEvent, "clipboardData", { value: pasteTransfer });
        editor.dispatchEvent(pasteEvent);
        expect(pasteEvent.defaultPrevented).toBe(true);

        const afterPaste = [
          "Sources",
          "",
          "[Attached text file: pasted.txt]",
          "pasted text",
          "[End attached text file: pasted.txt]",
        ].join("\n");
        await waitForComposerText(afterPaste);

        const dropTransfer = new DataTransfer();
        dropTransfer.items.add(new File(["dropped text"], "dropped.txt", { type: "text/plain" }));
        const composerSurface = editor.closest<HTMLElement>(
          "[data-chat-composer-mobile-collapsed]",
        );
        expect(composerSurface?.parentElement).toBeTruthy();
        composerSurface!.parentElement!.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dropTransfer,
          }),
        );

        const expected = [
          afterPaste,
          "",
          "[Attached text file: dropped.txt]",
          "dropped text",
          "[End attached text file: dropped.txt]",
        ].join("\n");
        await waitForComposerText(expected);
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          expected,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows visible errors for empty, binary, and oversized .txt files", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-attach-invalid-text" as MessageId,
          targetText: "attach invalid text target",
        }),
      });

      try {
        await waitForComposerEditor();
        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();

        const selectFile = (file: File) => {
          const transfer = new DataTransfer();
          transfer.items.add(file);
          fileInput!.files = transfer.files;
          fileInput!.dispatchEvent(new Event("change", { bubbles: true }));
        };

        selectFile(new File([], "empty.txt", { type: "text/plain" }));
        await vi.waitFor(
          () => expect(document.body.textContent).toContain("'empty.txt' is empty."),
          { timeout: 8_000, interval: 16 },
        );

        selectFile(
          new File([new Uint8Array([0x61, 0x00, 0x62])], "binary.txt", {
            type: "text/plain",
          }),
        );
        await vi.waitFor(
          () =>
            expect(document.body.textContent).toContain(
              "'binary.txt' is not valid UTF-8 or BOM-marked UTF-16 plain text.",
            ),
          { timeout: 8_000, interval: 16 },
        );

        selectFile(
          new File([new Uint8Array(256 * 1024 + 1)], "oversized.txt", { type: "text/plain" }),
        );
        await vi.waitFor(
          () =>
            expect(document.body.textContent).toContain(
              "'oversized.txt' exceeds the 256 KiB text-file limit.",
            ),
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("reports an unsupported all-files selection instead of silently dropping it", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-attach-unsupported" as MessageId,
          targetText: "attach unsupported target",
        }),
      });

      try {
        await waitForComposerEditor();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this text");
        await waitForComposerText("Keep this text");

        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();
        const transfer = new DataTransfer();
        transfer.items.add(
          new File([new Uint8Array([1, 2, 3])], "not-supported.zip", {
            type: "application/zip",
          }),
        );
        fileInput!.files = transfer.files;
        fileInput!.dispatchEvent(new Event("change", { bubbles: true }));

        await vi.waitFor(
          () => {
            expect(document.body.textContent).toContain("Some files were not added");
            expect(document.body.textContent).toContain(
              "Attach images, plain-text .txt files, or WebM, MP4, MOV, OGV, MKV, and other browser-decodable video references.",
            );
          },
          { timeout: 8_000, interval: 16 },
        );
        await waitForComposerText("Keep this text");
      } finally {
        await mounted.cleanup();
      }
    });

    it("exposes the attach-files button in the mobile keyboard overlay", async () => {
      // Headless Chromium reports a fine pointer, so force the touch media query
      // the composer uses to detect on-screen-keyboard devices.
      const restoreTouchMediaQuery = forceOnScreenKeyboardMediaQuery();
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-mobile-attach-image" as MessageId,
          targetText: "mobile attach image target",
        }),
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "attach on mobile");
        await waitForLayout();

        const expandButton = await waitForElement(
          () => document.querySelector<HTMLButtonElement>('button[aria-label="Expand composer"]'),
          "Unable to find compact composer expand button.",
        );
        expandButton.click();

        // Focusing opens the on-screen-keyboard overlay, which hides the footer
        // and surfaces the attach control alongside the primary action so touch
        // users can add a file without a paste/drag affordance.
        const overlayAttachButton = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-chat-composer-mobile-pending-actions="true"] button[aria-label="Attach files"]',
            ),
          "Unable to find mobile overlay attach-files button.",
        );
        const overlayCameraButton = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-chat-composer-mobile-pending-actions="true"] button[aria-label="Open camera"]',
            ),
          "Unable to find mobile overlay camera button.",
        );
        expect(overlayAttachButton.nextElementSibling).toBe(overlayCameraButton);

        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();

        let pickerOpened = false;
        const originalClick = fileInput!.click.bind(fileInput!);
        fileInput!.click = () => {
          pickerOpened = true;
        };
        overlayAttachButton.click();
        expect(pickerOpened).toBe(true);
        fileInput!.click = originalClick;
      } finally {
        await mounted.cleanup();
        restoreTouchMediaQuery();
      }
    });

    it("shows an attachment count pill in the collapsed mobile composer", async () => {
      const restoreTouchMediaQuery = forceOnScreenKeyboardMediaQuery();
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-mobile-attachment-pill" as MessageId,
          targetText: "mobile attachment pill target",
        }),
      });

      try {
        const file = new File([new Uint8Array([1, 2, 3, 4])], "diagram.png", { type: "image/png" });
        useComposerDraftStore.getState().addImage(THREAD_REF, {
          type: "image",
          id: "composer-image-pill",
          name: "diagram.png",
          mimeType: "image/png",
          sizeBytes: file.size,
          previewUrl: URL.createObjectURL(file),
          file,
        });
        await waitForLayout();

        // Collapsed (keyboard down) hides the preview strip, so the count pill is
        // the only signal the attachment is still there.
        const pill = await waitForElement(
          () =>
            Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
              button.getAttribute("aria-label")?.includes("1 attachment attached"),
            ) ?? null,
          "Unable to find collapsed-composer attachment pill.",
        );
        expect(pill.textContent).toContain("1 attachment");

        // Tapping it expands the composer so the attachment can be managed.
        pill.click();
        await vi.waitFor(
          () => {
            const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
            expect(editor?.getAttribute("contenteditable")).toBe("true");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
        restoreTouchMediaQuery();
      }
    });

    it("keeps Enter-staged follow-ups visible until the operator explicitly steers", async () => {
      const originalReadAsDataUrl = FileReader.prototype.readAsDataURL;
      let releaseFileRead: (() => void) | null = null;
      const activeTurnId = "turn-enter-stages-follow-up" as TurnId;
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-enter-stages-follow-up" as MessageId,
        targetText: "active turn before queued follow-ups",
      });
      const runningSnapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) => ({
          ...thread,
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running" as const,
            activeTurnId,
            updatedAt: isoAt(1_001),
          },
          updatedAt: isoAt(1_001),
        })),
      };
      let nextSequence = runningSnapshot.snapshotSequence;

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: runningSnapshot,
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: nextFixture.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: {
                ...provider.runtimeCapabilities,
                liveSteer: "supported",
                threadGoals: provider.runtimeCapabilities?.threadGoals ?? "unsupported",
              },
            })),
          };
        },
        resolveRpc: (body) => {
          if (
            body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand ||
            body.type !== "thread.manual-follow-up.enqueue"
          ) {
            if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
              nextSequence += 1;
              return { sequence: nextSequence };
            }
            return undefined;
          }

          const enqueueRequest = body as NormalizedWsRpcRequestBody &
            Extract<ClientOrchestrationCommand, { type: "thread.manual-follow-up.enqueue" }>;
          nextSequence += 1;
          const currentThread = fixture.snapshot.threads[0]!;
          const projectedThread: OrchestrationReadModel["threads"][number] = {
            ...currentThread,
            manualFollowUps: [
              ...currentThread.manualFollowUps,
              {
                id: enqueueRequest.followUpId,
                message: {
                  ...enqueueRequest.message,
                  attachments: enqueueRequest.message.attachments.map((attachment, index) => ({
                    type: attachment.type,
                    id: `${enqueueRequest.followUpId}-attachment-${index}`,
                    name: attachment.name,
                    mimeType: attachment.mimeType,
                    sizeBytes: attachment.sizeBytes,
                  })),
                },
                dispatch: enqueueRequest.dispatch,
                status: "queued",
                enqueuedAt: enqueueRequest.createdAt,
                activatedAt: null,
                activationCommandId: null,
              },
            ],
            updatedAt: enqueueRequest.createdAt,
          };
          fixture.snapshot = {
            ...fixture.snapshot,
            snapshotSequence: nextSequence,
            threads: [projectedThread],
            updatedAt: enqueueRequest.createdAt,
          };
          queueMicrotask(() => {
            rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
              kind: "snapshot",
              snapshot: {
                snapshotSequence: nextSequence,
                thread: projectedThread,
              },
            });
          });
          return { sequence: nextSequence };
        },
      });

      try {
        FileReader.prototype.readAsDataURL = function (_blob: Blob): void {
          const reader = this;
          releaseFileRead = () => {
            Object.defineProperty(reader, "result", {
              configurable: true,
              value: "data:image/png;base64,AQID",
            });
            reader.dispatchEvent(new ProgressEvent("load"));
          };
        };
        useComposerDraftStore
          .getState()
          .setPrompt(THREAD_REF, "First command should wait for explicit Steer");
        const queuedImage = new File([new Uint8Array([1, 2, 3])], "queued.png", {
          type: "image/png",
        });
        useComposerDraftStore.getState().addImage(THREAD_REF, {
          type: "image",
          id: "queued-follow-up-image",
          name: queuedImage.name,
          mimeType: queuedImage.type,
          sizeBytes: queuedImage.size,
          previewUrl: URL.createObjectURL(queuedImage),
          file: queuedImage,
        });
        await waitForLayout();
        await pressComposerKey("Enter");

        await vi.waitFor(
          () => {
            const manualCommands = wsRequests.filter(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                typeof request.type === "string" &&
                request.type.startsWith("thread.manual-follow-up."),
            );
            expect(manualCommands.map((request) => request.type)).toEqual([
              "thread.manual-follow-up.reserve",
            ]);
            const reservation = manualCommands[0];
            expect("message" in reservation!).toBe(false);
            expect("attachments" in reservation!).toBe(false);
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(releaseFileRead).not.toBeNull();
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "First command should wait for explicit Steer",
        );
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.images).toHaveLength(
          1,
        );
        const releaseQueuedFileRead = releaseFileRead as unknown as () => void;
        releaseFileRead = null;
        releaseQueuedFileRead();

        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.manual-follow-up.enqueue",
              ),
            ).toHaveLength(1);
            expect(document.querySelector('[data-cafe-followup-queue="true"]')).toBeTruthy();
            expect(
              document.querySelector<HTMLButtonElement>(
                '.cafe-followup-steer-button[aria-label="Steer"]',
              ),
            ).toBeTruthy();
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "",
            ).toBe("");
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.images ?? [],
            ).toHaveLength(0);
          },
          { timeout: 8_000, interval: 16 },
        );

        // A state-change pass and the watchdog must not consume a queued item
        // while a turn is running. Only the operator's Steer action may do so.
        await new Promise((resolve) => window.setTimeout(resolve, 1_100));
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.manual-follow-up.activate",
          ),
        ).toBe(false);

        useComposerDraftStore
          .getState()
          .setPrompt(THREAD_REF, "Second command should remain behind the first");
        await waitForLayout();
        await pressComposerKey("Enter");

        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.manual-follow-up.enqueue",
              ),
            ).toHaveLength(2);
            expect(document.body.textContent ?? "").toContain("2 messages queued");
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.manual-follow-up.activate",
          ),
        ).toBe(false);

        document
          .querySelector<HTMLButtonElement>('.cafe-followup-steer-button[aria-label="Steer"]')!
          .click();
        await vi.waitFor(
          () => {
            const activation = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.manual-follow-up.activate",
            );
            const firstEnqueue = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.manual-follow-up.enqueue",
            );
            expect(activation?.followUpId).toBe(firstEnqueue?.followUpId);
            expect(activation?.activationMode).toBe("operator");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        FileReader.prototype.readAsDataURL = originalReadAsDataUrl;
        await mounted.cleanup();
      }
    });

    it.each(
      (["en", "ja", "dual"] as const).flatMap((uiLanguage) =>
        [430, 1800].map((width) => ({ uiLanguage, width })),
      ),
    )(
      "shows complete model and effort labels in $uiLanguage at $width pixels",
      async ({ uiLanguage, width }) => {
        const mounted = await mountChatView({
          viewport: { ...WIDE_FOOTER_VIEWPORT, width },
          snapshot: createSnapshotForTargetUser({
            targetMessageId: "msg-user-wide-model-label" as MessageId,
            targetText: "Model and effort label geometry",
          }),
          configureFixture: (nextFixture) => {
            const model = nextFixture.snapshot.threads[0]!.modelSelection.model;
            nextFixture.serverConfig = {
              ...nextFixture.serverConfig,
              providers: nextFixture.serverConfig.providers.map((provider) => ({
                ...provider,
                models: [
                  {
                    slug: model,
                    name: "GPT-5.6-Sol · Long model label / 長いモデル名",
                    isCustom: false,
                    capabilities: createModelCapabilities({
                      optionDescriptors: [
                        {
                          id: "reasoningEffort",
                          label: "Reasoning",
                          type: "select",
                          currentValue: "ultra",
                          options: [{ id: "ultra", label: "Ultra / 最大推論", isDefault: true }],
                        },
                      ],
                    }),
                  },
                ],
              })),
            };
          },
        });
        try {
          replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage });
          const model = await waitForElement(
            () => document.querySelector<HTMLElement>('[data-chat-provider-model-picker="true"]'),
            "Missing model picker",
          );
          const traits = await waitForElement(
            () => document.querySelector<HTMLElement>('[data-chat-provider-traits="true"]'),
            "Missing effort picker",
          );
          await waitForLayout();
          await vi.waitFor(() =>
            expect(document.documentElement.dataset.uiLanguage).toBe(uiLanguage),
          );
          const composer = model.closest<HTMLElement>(".cafe-composer-width")!;
          if (width === 1800) expect(composer.getBoundingClientRect().width).toBeGreaterThan(832);
          else expect(composer.getBoundingClientRect().width).toBeLessThanOrEqual(width);
          for (const control of [model, traits]) {
            expect(control.textContent!.trim().length).toBeGreaterThan(0);
            expect(control.scrollWidth).toBeLessThanOrEqual(control.clientWidth + 1);
            for (const label of control.querySelectorAll<HTMLElement>("span")) {
              expect(getComputedStyle(label).textOverflow).not.toBe("ellipsis");
              expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);
            }
          }
          const options = model.closest<HTMLElement>('[data-chat-composer-options="true"]')!;
          expect(options.scrollWidth).toBeLessThanOrEqual(options.clientWidth + 1);
          if (import.meta.env.VITE_CAPTURE_COMPOSER === "1") {
            await page.screenshot({
              path: `../../../../docs/pr-assets/player-composer/composer-${uiLanguage}-${width}.png`,
              save: true,
            });
          }
        } finally {
          await mounted.cleanup();
        }
      },
    );

    it("keeps every composer footer control and icon visible in dual-language mode", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-dual-language-footer" as MessageId,
          targetText: "dual language footer geometry",
        }),
      });

      try {
        // `uiLanguage` is renderer-local: it is deliberately never taken from
        // the environment server, so seeding `serverConfig.clientSettings` has
        // no effect. Drive the renderer snapshot directly.
        replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "dual" });
        const row = await waitForElement(
          () =>
            document.querySelector<HTMLElement>('[data-chat-composer-collapsed-controls="true"]'),
          "Unable to find composer collapsed controls row.",
        );
        await waitForLayout();

        // Control: prove the fixture actually put the UI in dual mode. Without
        // this the geometry assertions below could pass vacuously against an
        // English layout and report the bug as fixed.
        await vi.waitFor(
          () => {
            expect(document.documentElement.dataset.uiLanguage).toBe("dual");
          },
          { timeout: 8_000, interval: 16 },
        );

        const rowRect = row.getBoundingClientRect();
        // The row scrolls horizontally with its scrollbar hidden, so anything
        // wider than the visible box is silently unreachable rather than
        // clipped with a cue. Overflow here is the defect, not a cosmetic one.
        expect(row.scrollWidth).toBeLessThanOrEqual(Math.ceil(row.clientWidth));

        const icons = Array.from(row.querySelectorAll<SVGElement>("svg"));
        expect(icons.length).toBeGreaterThan(0);
        for (const icon of icons) {
          const rect = icon.getBoundingClientRect();
          // A flex-shrunk icon collapses to zero width while its label survives.
          expect(rect.width).toBeGreaterThan(0);
          expect(rect.height).toBeGreaterThan(0);
          expect(rect.left).toBeGreaterThanOrEqual(rowRect.left - 0.5);
          expect(rect.right).toBeLessThanOrEqual(rowRect.right + 0.5);
        }
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps compact footer controls and icons visible in dual-language mode", async () => {
      // The compact footer is a different code path (CompactComposerControlsMenu)
      // from the wide footer covered above; dual-language regressions there
      // would otherwise ship unseen exactly as the wide-footer one did.
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-dual-language-compact" as MessageId,
          targetText: "dual language compact footer geometry",
        }),
      });

      try {
        replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "dual" });
        const row = await waitForElement(
          () =>
            document.querySelector<HTMLElement>('[data-chat-composer-collapsed-controls="true"]'),
          "Unable to find composer collapsed controls row.",
        );
        await waitForLayout();
        await vi.waitFor(
          () => {
            expect(document.documentElement.dataset.uiLanguage).toBe("dual");
          },
          { timeout: 8_000, interval: 16 },
        );

        const rowRect = row.getBoundingClientRect();
        expect(row.scrollWidth).toBeLessThanOrEqual(Math.ceil(row.clientWidth));
        // The compact worker control intentionally hides only its dropdown chevron.
        // Keep checking every other icon so a flex-shrunk control still fails.
        const compactAgentChevron = row.querySelector<SVGElement>(
          '[data-thread-agent-control="true"] > svg.lucide-chevron-down',
        );
        expect(compactAgentChevron).toBeTruthy();
        expect(getComputedStyle(compactAgentChevron!).display).toBe("none");
        const icons = Array.from(row.querySelectorAll<SVGElement>("svg")).filter(
          (icon) => icon !== compactAgentChevron,
        );
        expect(icons.length).toBeGreaterThan(0);
        for (const icon of icons) {
          const rect = icon.getBoundingClientRect();
          expect(rect.width).toBeGreaterThan(0);
          expect(rect.height).toBeGreaterThan(0);
          expect(rect.left).toBeGreaterThanOrEqual(rowRect.left - 0.5);
          expect(rect.right).toBeLessThanOrEqual(rowRect.right + 0.5);
        }
      } finally {
        await mounted.cleanup();
      }
    });

    it("recalls previously sent prompts with ArrowUp and returns with ArrowDown", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-prompt-history-recall" as MessageId,
          targetText: "prompt history recall",
        }),
      });

      try {
        // Submitting records history. The fixture's send stub does not clear
        // the draft, so empty it explicitly rather than depend on send
        // semantics that are not what this test is about.
        for (const sent of ["first recalled command", "second recalled command"]) {
          useComposerDraftStore.getState().setPrompt(THREAD_REF, sent);
          await waitForLayout();
          await pressComposerKey("Enter");
          useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
          await waitForComposerText("");
        }

        // ArrowUp from an empty composer recalls the most recent submission.
        // History is session-wide, so this asserts only the entries this test
        // contributed rather than absolute positions in a shared ring.
        await pressComposerKey("ArrowUp");
        await waitForComposerText("second recalled command");

        // ArrowDown past the newest entry leaves recall and empties the composer.
        await pressComposerKey("ArrowDown");
        await waitForComposerText("");
      } finally {
        await mounted.cleanup();
      }
    });

    it("never discards an in-progress draft when ArrowUp is pressed", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-prompt-history-draft" as MessageId,
          targetText: "prompt history draft guard",
        }),
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "sent so history is non-empty");
        await waitForLayout();
        await pressComposerKey("Enter");
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
        await waitForComposerText("");

        useComposerDraftStore.getState().setPrompt(THREAD_REF, "half-written draft");
        await waitForLayout();
        await pressComposerKey("ArrowUp");
        await waitForLayout();

        // Recall only starts from an empty composer, so ArrowUp is declined and
        // the operator's text is never replaced by a history entry. (The key
        // helper types the unhandled key literally, which is why this asserts
        // containment rather than exact equality.)
        const draftAfterArrowUp =
          useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt ?? "";
        expect(draftAfterArrowUp).toContain("half-written draft");
        expect(draftAfterArrowUp).not.toContain("sent so history is non-empty");
      } finally {
        await mounted.cleanup();
      }
    });

    it("waits for an in-flight reservation before cancelling a removed local row", async () => {
      const activeTurnId = "turn-cancel-reserving-follow-up" as TurnId;
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-cancel-reserving-follow-up" as MessageId,
        targetText: "active turn before cancellation race",
      });
      const runningSnapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) => ({
          ...thread,
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running" as const,
            activeTurnId,
            updatedAt: isoAt(1_001),
          },
          updatedAt: isoAt(1_001),
        })),
      };
      let nextSequence = runningSnapshot.snapshotSequence;
      let releaseReservation: (() => void) | null = null;
      const fileReadSpy = vi.spyOn(FileReader.prototype, "readAsDataURL");
      const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: runningSnapshot,
        resolveRpc: (body) => {
          if (
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            body.type === "thread.manual-follow-up.reserve"
          ) {
            return new Promise<{ sequence: number }>((resolve) => {
              releaseReservation = () => {
                nextSequence += 1;
                resolve({ sequence: nextSequence });
              };
            });
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            nextSequence += 1;
            return { sequence: nextSequence };
          }
          return undefined;
        },
      });

      try {
        const queuedImage = new File([new Uint8Array([4, 5, 6])], "cancelled.png", {
          type: "image/png",
        });
        const originalPreviewUrl = URL.createObjectURL(queuedImage);
        useComposerDraftStore
          .getState()
          .setPrompt(THREAD_REF, "Keep this draft after cancelling the queued copy");
        useComposerDraftStore.getState().addImage(THREAD_REF, {
          type: "image",
          id: "cancel-reserving-image",
          name: queuedImage.name,
          mimeType: queuedImage.type,
          sizeBytes: queuedImage.size,
          previewUrl: originalPreviewUrl,
          file: queuedImage,
        });
        await waitForLayout();
        // Draft attachment persistence may read the File before submission.
        // This assertion is scoped to the queue pipeline after Enter.
        fileReadSpy.mockClear();
        await pressComposerKey("Enter");

        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.manual-follow-up.reserve",
              ),
            ).toHaveLength(1);
            expect(releaseReservation).not.toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );
        document
          .querySelector<HTMLButtonElement>('button[aria-label="Remove queued message"]')!
          .click();
        await waitForLayout();
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.manual-follow-up.cancel",
          ),
        ).toBe(false);
        expect(fileReadSpy).not.toHaveBeenCalled();

        const release = releaseReservation as unknown as () => void;
        releaseReservation = null;
        release();

        await vi.waitFor(
          () => {
            const reservation = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.manual-follow-up.reserve",
            );
            const cancellation = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.manual-follow-up.cancel",
            );
            expect(cancellation?.followUpId).toBe(reservation?.followUpId);
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.manual-follow-up.enqueue",
              ),
            ).toBe(false);
            expect(document.querySelector('[data-cafe-followup-queue="true"]')).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );
        const retainedDraft = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
        expect(retainedDraft?.prompt).toBe("Keep this draft after cancelling the queued copy");
        expect(retainedDraft?.images).toHaveLength(1);
        expect(retainedDraft?.images[0]?.previewUrl).toBe(originalPreviewUrl);
        expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(originalPreviewUrl);
        expect(fileReadSpy).not.toHaveBeenCalled();

        // Clear-all must use the same reserve-then-cancel barrier; deleting the
        // local row before reserve settlement would strand an invisible item.
        fileReadSpy.mockClear();
        await pressComposerKey("Enter");
        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.manual-follow-up.reserve",
              ),
            ).toHaveLength(2);
            expect(releaseReservation).not.toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );
        const clearButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.trim() === "Clear",
        );
        expect(clearButton).toBeTruthy();
        clearButton!.click();
        await waitForLayout();
        expect(
          wsRequests.filter(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.manual-follow-up.cancel",
          ),
        ).toHaveLength(1);

        const releaseClearReservation = releaseReservation as unknown as () => void;
        releaseReservation = null;
        releaseClearReservation();
        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.manual-follow-up.cancel",
              ),
            ).toHaveLength(2);
            expect(document.querySelector('[data-cafe-followup-queue="true"]')).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.manual-follow-up.enqueue",
          ),
        ).toBe(false);
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Keep this draft after cancelling the queued copy",
        );
        expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(originalPreviewUrl);
      } finally {
        fileReadSpy.mockRestore();
        revokeObjectUrlSpy.mockRestore();
        await mounted.cleanup();
      }
    });

    it("marks ready-session FIFO draining as automatic-after-settlement", async () => {
      const followUpId = ManualFollowUpId.make("manual-follow-up-ready-auto-drain");
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-ready-auto-drain" as MessageId,
        targetText: "completed work before automatic drain",
      });
      const readySnapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) => ({
          ...thread,
          manualFollowUps: [
            {
              id: followUpId,
              message: {
                messageId: "msg-ready-auto-drain-follow-up" as MessageId,
                role: "user" as const,
                text: "Run me only after confirmed settlement.",
                attachments: [],
              },
              dispatch: {
                modelSelection: thread.modelSelection,
                titleSeed: "Ready auto drain",
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
              },
              status: "queued" as const,
              enqueuedAt: isoAt(1_020),
              activatedAt: null,
              activationCommandId: null,
            },
          ],
          updatedAt: isoAt(1_020),
        })),
      };
      let nextSequence = readySnapshot.snapshotSequence;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: readySnapshot,
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            nextSequence += 1;
            return { sequence: nextSequence };
          }
          return undefined;
        },
      });

      try {
        await vi.waitFor(
          () => {
            const activation = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.manual-follow-up.activate",
            );
            expect(activation?.followUpId).toBe(followUpId);
            expect(activation?.activationMode).toBe("automatic-after-settlement");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("accepts queued follow-ups while the provider session is starting", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-provider-starting" as MessageId,
          targetText: "provider starting",
          sessionStatus: "starting",
        }),
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "follow-up while starting");
        await waitForLayout();

        await vi.waitFor(
          () => {
            const queueButton = document.querySelector<HTMLButtonElement>(
              'button[aria-label="Queue message"]',
            );
            expect(queueButton).toBeTruthy();
            expect(queueButton?.disabled).toBe(false);
            expect(queueButton?.querySelector(".animate-spin")).toBeNull();

            const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
            expect(editor).toBeTruthy();
            expect(editor?.getAttribute("contenteditable")).toBe("true");
          },
          { timeout: 8_000, interval: 16 },
        );
        await expect.element(page.getByText("Starting Codex...")).toBeVisible();
      } finally {
        await mounted.cleanup();
      }
    });

    it("toggles plan mode with Shift+Tab only while the composer is focused", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-target-hotkey" as MessageId,
          targetText: "hotkey target",
        }),
      });

      try {
        const initialModeButton = await waitForInteractionModeButton("Build");
        expect(initialModeButton.title).toContain("enter plan mode");

        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        await waitForLayout();

        expect((await waitForInteractionModeButton("Build")).title).toContain("enter plan mode");

        const composerEditor = await waitForComposerEditor();
        composerEditor.focus();
        composerEditor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );

        await vi.waitFor(
          async () => {
            expect((await waitForInteractionModeButton("Plan")).title).toContain(
              "return to normal build mode",
            );
          },
          { timeout: 8_000, interval: 16 },
        );

        composerEditor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );

        await vi.waitFor(
          async () => {
            expect((await waitForInteractionModeButton("Build")).title).toContain(
              "enter plan mode",
            );
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("cycles Claude's four normal permission modes with Shift+Tab", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-target-claude-mode-hotkey" as MessageId,
          targetText: "claude mode hotkey target",
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              ...nextFixture.serverConfig.providers,
              {
                driver: ProviderDriverKind.make("claudeAgent"),
                instanceId: ProviderInstanceId.make("claudeAgent"),
                enabled: true,
                installed: true,
                version: "2.1.216",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "claude-opus-4-8",
                    name: "Claude Opus 4.8",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          };
        },
      });

      try {
        await waitForInteractionModeButton("Manual");
        const composerEditor = await waitForComposerEditor();
        composerEditor.focus();

        for (const expectedLabel of ["Accept edits", "Plan", "Auto", "Manual"] as const) {
          composerEditor.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Tab",
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
          await waitForInteractionModeButton(expectedLabel);
        }
      } finally {
        await mounted.cleanup();
      }
    });

    it("uses the active draft route session when changing the base branch", async () => {
      const staleDraftId = draftIdFromPath("/draft/draft-stale-branch-session");
      const activeDraftId = draftIdFromPath("/draft/draft-active-branch-session");

      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [staleDraftId]: {
            threadId: THREAD_ID,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: `${PROJECT_DRAFT_KEY}:stale`,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            envMode: "worktree",
          },
          [activeDraftId]: {
            threadId: THREAD_ID,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: PROJECT_DRAFT_KEY,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            envMode: "worktree",
          },
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {
          [`${PROJECT_DRAFT_KEY}:stale`]: staleDraftId,
          [PROJECT_DRAFT_KEY]: activeDraftId,
        },
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        initialPath: `/draft/${activeDraftId}`,
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.vcsListRefs) {
            return {
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: 2,
              refs: [
                {
                  name: "main",
                  current: true,
                  isDefault: true,
                  worktreePath: null,
                },
                {
                  name: "release/next",
                  current: false,
                  isDefault: false,
                  worktreePath: null,
                },
              ],
            };
          }
          return undefined;
        },
      });

      try {
        const branchButton = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("button")).find(
              (button) => button.textContent?.trim() === "From main",
            ) as HTMLButtonElement | null,
          'Unable to find branch selector button with "From main".',
        );
        branchButton.click();

        const branchOption = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("span")).find(
              (element) => element.textContent?.trim() === "release/next",
            ) as HTMLSpanElement | null,
          'Unable to find the "release/next" branch option.',
        );
        branchOption.click();

        await vi.waitFor(
          () => {
            expect(useComposerDraftStore.getState().getDraftSession(activeDraftId)?.branch).toBe(
              "release/next",
            );
            expect(useComposerDraftStore.getState().getDraftSession(staleDraftId)?.branch).toBe(
              "main",
            );
          },
          { timeout: 8_000, interval: 16 },
        );

        await vi.waitFor(
          () => {
            const updatedButton = Array.from(document.querySelectorAll("button")).find((button) =>
              button.textContent?.trim().includes("From release/next"),
            );
            expect(updatedButton).toBeTruthy();
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the new worktree branch picker anchored at the top when opening with a preselected branch", async () => {
      const draftId = DraftId.make("draft-branch-picker-scroll-regression");
      const branches = [
        {
          name: "feature/current",
          current: true,
          isDefault: false,
          worktreePath: null,
        },
        {
          name: "main",
          current: false,
          isDefault: true,
          worktreePath: null,
        },
        ...Array.from({ length: 48 }, (_, index) => ({
          name: `feature/${String(index).padStart(2, "0")}`,
          current: false,
          isDefault: false,
          worktreePath: null,
        })),
        {
          name: "feature/selected",
          current: false,
          isDefault: false,
          worktreePath: null,
        },
      ];

      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [draftId]: {
            threadId: THREAD_ID,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: PROJECT_DRAFT_KEY,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature/selected",
            worktreePath: null,
            envMode: "worktree",
          },
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {
          [PROJECT_DRAFT_KEY]: draftId,
        },
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        initialPath: `/draft/${draftId}`,
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.vcsListRefs) {
            return {
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: branches.length,
              refs: branches,
            };
          }
          return undefined;
        },
      });

      try {
        const branchButton = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("button")).find(
              (button) => button.textContent?.trim() === "From feature/selected",
            ) as HTMLButtonElement | null,
          'Unable to find branch selector button with "From feature/selected".',
        );
        branchButton.click();

        await waitForElement(
          () => document.querySelector<HTMLInputElement>('input[placeholder="Search refs..."]'),
          "Unable to find ref search input.",
        );

        const popup = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-slot="combobox-popup"]'),
          "Unable to find the branch picker popup.",
        );

        await vi.waitFor(
          () => {
            const popupSpans = Array.from(popup.querySelectorAll("span"));
            expect(
              popupSpans.some((element) => element.textContent?.trim() === "feature/current"),
            ).toBe(true);
            expect(popupSpans.some((element) => element.textContent?.trim() === "main")).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("surrounds selected plain text and preserves the inner selection for repeated wrapping", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-surround-basic" as MessageId,
          targetText: "surround basic",
        }),
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "selected");
        await waitForComposerText("selected");
        await setComposerSelectionByTextOffsets({ start: 0, end: "selected".length });
        await pressComposerKey("(");
        await waitForComposerText("(selected)");

        await pressComposerKey("[");
        await waitForComposerText("([selected])");
      } finally {
        await mounted.cleanup();
      }
    });

    it("leaves collapsed-caret typing unchanged for surround symbols", async () => {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "selected");

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-surround-collapsed" as MessageId,
          targetText: "surround collapsed",
        }),
      });

      try {
        await waitForComposerText("selected");
        await setComposerSelectionByTextOffsets({
          start: "selected".length,
          end: "selected".length,
        });
        await pressComposerKey("(");
        await waitForComposerText("selected(");
      } finally {
        await mounted.cleanup();
      }
    });

    it("supports symmetric and backward-selection surrounds", async () => {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "backward");

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-surround-backward" as MessageId,
          targetText: "surround backward",
        }),
      });

      try {
        await waitForComposerText("backward");
        await setComposerSelectionByTextOffsets({
          start: 0,
          end: "backward".length,
          direction: "backward",
        });
        await pressComposerKey("*");
        await waitForComposerText("*backward*");
      } finally {
        await mounted.cleanup();
      }
    });

    it("supports option-produced surround symbols like guillemets", async () => {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "quoted");

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-surround-guillemet" as MessageId,
          targetText: "surround guillemet",
        }),
      });

      try {
        await waitForComposerText("quoted");
        await setComposerSelectionByTextOffsets({ start: 0, end: "quoted".length });
        await pressComposerKey("«");
        await waitForComposerText("«quoted»");
      } finally {
        await mounted.cleanup();
      }
    });

    it("supports dead-key composition that resolves to another surround symbol without an extra undo step", async () => {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "quoted");

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-surround-dead-quote" as MessageId,
          targetText: "surround dead quote",
        }),
      });

      try {
        await waitForComposerText("quoted");
        await setComposerSelectionByTextOffsets({ start: 0, end: "quoted".length });
        const composerEditor = await waitForComposerEditor();
        composerEditor.focus();
        composerEditor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Dead",
            bubbles: true,
            cancelable: true,
          }),
        );
        composerEditor.dispatchEvent(
          new InputEvent("beforeinput", {
            data: "'",
            inputType: "insertCompositionText",
            bubbles: true,
            cancelable: true,
          }),
        );
        const resolvedInputEvent = new InputEvent("beforeinput", {
          data: "'",
          inputType: "insertText",
          bubbles: true,
          cancelable: true,
        });
        composerEditor.dispatchEvent(resolvedInputEvent);
        expect(resolvedInputEvent.defaultPrevented).toBe(true);
        await waitForComposerText("'quoted'");
        await pressComposerUndo();
        await waitForComposerText("quoted");
      } finally {
        await mounted.cleanup();
      }
    });

    it("surrounds text after a mention using the correct expanded offsets", async () => {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "hi @package.json there");

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-surround-after-mention" as MessageId,
          targetText: "surround after mention",
        }),
      });

      try {
        await vi.waitFor(
          () => {
            expect(document.body.textContent).toContain("package.json");
          },
          { timeout: 8_000, interval: 16 },
        );
        await waitForComposerText("hi @package.json there");
        await setComposerSelectionByTextOffsets({
          start: "hi package.json ".length,
          end: "hi package.json there".length,
        });
        await pressComposerKey("(");
        await waitForComposerText("hi @package.json (there)");
      } finally {
        await mounted.cleanup();
      }
    });

    it("falls back to normal replacement when the selection includes a mention token", async () => {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "hi @package.json there ");

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-surround-token" as MessageId,
          targetText: "surround token",
        }),
      });

      try {
        await vi.waitFor(
          () => {
            expect(document.body.textContent).toContain("package.json");
          },
          { timeout: 8_000, interval: 16 },
        );
        await selectAllComposerContent();
        await pressComposerKey("(");
        await waitForComposerText("(");
      } finally {
        await mounted.cleanup();
      }
    });
  }

  if (chatViewBrowserPart === "navigation") {
    it("opens Task Atrium on demand, filters work, and opens the exact thread", async () => {
      const snapshot = createSnapshotWithSecondaryProject();
      const threadId = "thread-secondary-project" as ThreadId;
      const turnId = TurnId.make("atrium-turn");
      const childActivity = {
        id: EventId.make("atrium-child"),
        createdAt: isoAt(33),
        tone: "info",
        kind: "task.progress",
        summary: "Checking links",
        turnId,
        payload: { taskId: "native-task-1" },
      } as const;
      const child = {
        id: "native-task-1",
        provider: "claudeAgent",
        activityId: childActivity.id,
        label: "Link reviewer",
        turnId,
        startedAt: childActivity.createdAt,
      } as const;
      const usage = { generatingMs: 3_000, outputTokens: 450, userMessages: 8 };
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id !== threadId || !thread.session
              ? thread
              : {
                  ...thread,
                  latestTurn: {
                    turnId,
                    state: "running",
                    requestedAt: isoAt(31),
                    startedAt: isoAt(32),
                    completedAt: null,
                    assistantMessageId: null,
                  },
                  session: {
                    ...thread.session,
                    providerName: "claudeAgent",
                    status: "running",
                    activeTurnId: turnId,
                  },
                  activities: [
                    childActivity,
                    {
                      ...childActivity,
                      id: EventId.make("atrium-rate"),
                      createdAt: isoAt(34),
                      kind: "context-window.updated",
                      summary: "Context updated",
                      payload: {
                        usedTokens: 12_000,
                        maxTokens: 200_000,
                        responseGeneration: { outputTokens: 160, durationMs: 2_000 },
                      },
                    },
                  ],
                },
          ),
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.usageStatsGet) {
            return {
              totals: usage,
              today: { day: "2026-03-04", ...usage },
              days: [],
              tokenBreakdown: [],
              accountingDays: [
                {
                  day: "2026-03-04",
                  provider: "claudeAgent",
                  role: "child",
                  model: "claude-sonnet",
                  inputTokens: 1_000,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  outputTokens: 120,
                  reasoningOutputTokens: 0,
                },
              ],
              activeSessionCount: 1,
              collectionEnabled: true,
              asOfMs: BASE_TIME_MS,
            };
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage) {
            return {
              threadId,
              turnId,
              offset: 0,
              limit: 1,
              totalCount: 1,
              activities: [childActivity],
            };
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.getThreadAgentConversations) {
            if (body.projectId !== SECOND_PROJECT_ID || body.threadId !== threadId) {
              return { kind: "list", children: [], nextBefore: null };
            }
            if (body.child) {
              return {
                kind: "detail",
                entries: [
                  {
                    id: "child-reply",
                    kind: "reply",
                    text: "Checked the internal links.",
                    createdAt: isoAt(34),
                  },
                ],
                nextBefore: null,
              };
            }
            return {
              kind: "list",
              children: [
                child,
                {
                  ...child,
                  id: "prior-task",
                  label: "Earlier agent",
                  turnId: TurnId.make("prior-turn"),
                },
              ],
              nextBefore: null,
            };
          }
          return undefined;
        },
      });
      try {
        const dialog = page.getByRole("dialog", { name: "Task Atrium" });
        await expect.element(dialog).not.toBeInTheDocument();
        expect(wsRequests.some((body) => body._tag === WS_METHODS.usageStatsGet)).toBe(false);
        const launcher = page.getByRole("button", { name: "Task Atrium" });
        await expect.element(launcher).toBeVisible();
        await launcher.click({ timeout: 5_000 });
        await expect.element(dialog.getByText("120 output tokens")).toBeVisible();
        await dialog
          .getByRole("combobox", { name: "Project", exact: true })
          .selectOptions(SECOND_PROJECT_ID);
        await expect
          .element(dialog.getByRole("button", { name: new RegExp(THREAD_TITLE) }))
          .not.toBeInTheDocument();
        await expect.element(dialog.getByText("Archived Docs Notes")).not.toBeInTheDocument();
        await dialog.getByRole("combobox", { name: "Project", exact: true }).selectOptions("");
        await dialog.getByRole("button", { name: /Release checklist/ }).click({ timeout: 5_000 });
        await expect.element(dialog.getByText(/Link reviewer · Running/)).toBeVisible();
        await expect.element(dialog.getByText("Earlier agent")).not.toBeInTheDocument();
        await expect
          .element(
            dialog
              .getByRole("region", { name: "Recent work" })
              .getByText("Checking links", { exact: true }),
          )
          .toBeVisible();
        await page.screenshot({ path: "./__screenshots__/task-atrium.png" });
        await dialog.getByText(/Link reviewer · Running/).click({ timeout: 5_000 });
        await dialog.getByRole("button", { name: "Open conversation" }).click({ timeout: 5_000 });
        const childDialog = page.getByRole("dialog", { name: "Link reviewer" });
        await expect.element(childDialog.getByText("Checked the internal links.")).toBeVisible();
        expect(wsRequests).toContainEqual(
          expect.objectContaining({
            _tag: ORCHESTRATION_WS_METHODS.getThreadAgentConversations,
            projectId: SECOND_PROJECT_ID,
            threadId,
            child: { id: child.id, provider: child.provider, activityId: child.activityId },
          }),
        );
        await childDialog
          .getByRole("button", { name: "Close", exact: true })
          .click({ timeout: 5_000 });
        await dialog.getByRole("button", { name: "Open thread" }).click({ timeout: 5_000 });
        await waitForURL(
          mounted.router,
          (pathname) => pathname === `/${LOCAL_ENVIRONMENT_ID}/${threadId}`,
          "Open the selected environment's thread.",
        );
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(page.getByText("80 tokens/s")).toBeVisible();
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 1,
            eventId: EventId.make("atrium-reroute-event"),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: isoAt(35),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.activity-appended",
            payload: {
              threadId,
              activity: {
                ...childActivity,
                id: EventId.make("atrium-reroute"),
                sequence: 2,
                createdAt: isoAt(35),
                kind: "model.rerouted",
                summary: "Model rerouted",
                payload: {},
              },
            },
          },
        });
        await expect.element(page.getByText("80 tokens/s")).not.toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the exact ambient YouTube player alive through Settings navigation and resize", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-youtube-settings-continuity" as MessageId,
          targetText: "youtube settings continuity",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              ambientVideoEnabled: true,
              ambientVideoSource: { kind: "video", id: "dQw4w9WgXcQ" },
              ambientVideoPresentationMode: "floating",
            },
            ambientExperienceCapabilities: {
              ...nextFixture.serverConfig.ambientExperienceCapabilities,
              youtubePlayer: true,
            },
          };
        },
      });

      try {
        const initialFrame = await waitForElement(
          () =>
            document.querySelector<HTMLIFrameElement>(
              'iframe[title="Ambient YouTube video player"]',
            ),
          "The configured ambient YouTube player should mount in chat.",
        );
        const initialParent = initialFrame.parentElement;
        const initialSource = initialFrame.src;

        await mounted.router.navigate({ to: "/settings" });
        await waitForURL(
          mounted.router,
          (pathname) => pathname.startsWith("/settings"),
          "Settings navigation should settle.",
        );
        await waitForLayout();

        const frameInSettings = document.querySelector<HTMLIFrameElement>(
          'iframe[title="Ambient YouTube video player"]',
        );
        expect(frameInSettings).toBe(initialFrame);
        expect(frameInSettings?.parentElement).toBe(initialParent);
        expect(frameInSettings?.src).toBe(initialSource);
        expect(document.querySelectorAll("iframe[src*='youtube-nocookie.com']")).toHaveLength(1);

        await mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: THREAD_ID },
        });
        await waitForURL(
          mounted.router,
          (pathname) => pathname === serverThreadPath(THREAD_ID),
          "Chat navigation should settle after leaving Settings.",
        );
        await waitForLayout();

        const returnedFrame = document.querySelector<HTMLIFrameElement>(
          'iframe[title="Ambient YouTube video player"]',
        );
        expect(returnedFrame).toBe(initialFrame);
        expect(returnedFrame?.parentElement).toBe(initialParent);
        expect(returnedFrame?.src).toBe(initialSource);
        expect(document.querySelectorAll("iframe[src*='youtube-nocookie.com']")).toHaveLength(1);

        await mounted.router.navigate({ to: "/settings" });
        await waitForURL(
          mounted.router,
          (pathname) => pathname.startsWith("/settings"),
          "Settings navigation should settle before resizing.",
        );
        await mounted.setContainerSize({ width: 600, height: DEFAULT_VIEWPORT.height });
        await vi.waitFor(
          () => {
            const resizedFrame = document.querySelector<HTMLIFrameElement>(
              'iframe[title="Ambient YouTube video player"]',
            );
            expect(resizedFrame).toBe(initialFrame);
            expect(resizedFrame?.parentElement).toBe(initialParent);
            expect(resizedFrame?.src).toBe(initialSource);
            expect(document.querySelectorAll("iframe[src*='youtube-nocookie.com']")).toHaveLength(
              1,
            );
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("saves distinct Auto Nudge prompts to exact same-project threads without arming either", async () => {
      const secondThreadId = "thread-auto-nudge-b" as ThreadId;
      let snapshot = addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-auto-nudge-a" as MessageId,
          targetText: "thread A",
        }),
        secondThreadId,
      );
      snapshot = setThreadAutoNudgeConfig(snapshot, THREAD_ID, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 3,
        prompt: "Saved prompt A",
      });
      snapshot = setThreadAutoNudgeConfig(snapshot, secondThreadId, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 9,
        prompt: "Saved prompt B",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      try {
        await expandAutoNudgeControls();
        const promptInput = page.getByRole("textbox", { name: "Prompt for this thread" });
        await expect.element(promptInput).toHaveValue("Saved prompt A");
        await promptInput.fill("Exact prompt for thread A");
        await page.getByRole("button", { name: "Save prompt" }).click();
        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.auto-nudge.configure" &&
                  request.threadId === THREAD_ID &&
                  request.expectedAuthorityRevision === 3 &&
                  request.mode === "off" &&
                  request.backgroundContinuation === false &&
                  request.prompt === "Exact prompt for thread A",
              ),
            ).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );

        await mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: secondThreadId },
        });
        await expandAutoNudgeControls();
        await expect.element(promptInput).toHaveValue("Saved prompt B");
        await promptInput.fill("Different prompt for thread B");
        await page.getByRole("button", { name: "Save prompt" }).click();
        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.auto-nudge.configure" &&
                  request.threadId === secondThreadId &&
                  request.expectedAuthorityRevision === 9 &&
                  request.mode === "off" &&
                  request.backgroundContinuation === false &&
                  request.prompt === "Different prompt for thread B",
              ),
            ).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(
          wsRequests.some((request) => request._tag === WS_METHODS.serverUpdateClientSettings),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("saves the Auto Nudge round cap through one exact thread authority instead of client settings", async () => {
      let snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-auto-nudge-limits" as MessageId,
        targetText: "exact thread limits",
      });
      snapshot = setThreadAutoNudgeConfig(snapshot, THREAD_ID, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 14,
        prompt: "Keep this exact thread moving",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      try {
        await expandAutoNudgeControls();
        await page.getByLabelText("Maximum rounds").fill("8");
        await page.getByRole("button", { name: "Save round cap" }).click();

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.auto-nudge.configure" &&
                  request.threadId === THREAD_ID &&
                  request.expectedAuthorityRevision === 14 &&
                  request.mode === "off" &&
                  request.prompt === "Keep this exact thread moving" &&
                  request.backgroundContinuation === false &&
                  request.maxRounds === 8,
              ),
            ).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(
          wsRequests.some((request) => request._tag === WS_METHODS.serverUpdateClientSettings),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("blocks a second same-thread configure while the exact revision write is pending", async () => {
      let resolveConfigure!: (value: { sequence: number }) => void;
      const configureResponse = new Promise<{ sequence: number }>((resolve) => {
        resolveConfigure = resolve;
      });
      let snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-auto-nudge-pending" as MessageId,
        targetText: "pending exact revision",
      });
      snapshot = setThreadAutoNudgeConfig(snapshot, THREAD_ID, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 12,
        prompt: "Original prompt",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.auto-nudge.configure"
            ? configureResponse
            : undefined,
      });

      try {
        await expandAutoNudgeControls();
        await page.getByRole("textbox", { name: "Prompt for this thread" }).fill("Pending prompt");
        await page.getByRole("button", { name: "Save prompt" }).click();
        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.auto-nudge.configure",
              ),
            ).toHaveLength(1);
          },
          { timeout: 8_000, interval: 16 },
        );
        const pendingSaveButton = await waitForElement(
          () =>
            Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
              button.textContent?.includes("Saving prompt"),
            ) ?? null,
          "Prompt save did not enter its pending state.",
        );
        expect(pendingSaveButton.disabled).toBe(true);
        pendingSaveButton.click();
        expect(
          wsRequests.filter(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.auto-nudge.configure",
          ),
        ).toHaveLength(1);
        await expect
          .element(page.getByRole("combobox", { name: "Auto nudge mode" }))
          .toBeDisabled();
      } finally {
        resolveConfigure({ sequence: snapshot.snapshotSequence + 1 });
        await mounted.cleanup();
      }
    });

    it("blocks enable when a different localhost port has durably stopped Auto Nudge", async () => {
      let snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-auto-nudge-cross-port-stop" as MessageId,
        targetText: "cross-port durable Stop",
      });
      snapshot = setThreadAutoNudgeConfig(snapshot, THREAD_ID, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 13,
        prompt: "Saved exact-thread prompt",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      try {
        await expandAutoNudgeControls();
        const arming = getConfirmedAutoNudgeArming();
        expect(arming.getSuppressedSnapshot()).toBe(false);
        const modeTrigger = page.getByRole("combobox", { name: "Auto nudge mode" });
        const modeTriggerElement = modeTrigger.element() as HTMLButtonElement;
        expect(modeTriggerElement.disabled).toBe(false);
        // Cookies are host-scoped but localStorage events are origin/port
        // scoped. Reproduce another renderer's Stop without notifying this
        // renderer's stale React snapshot.
        document.cookie = `${encodeURIComponent(AUTO_NUDGE_SUPPRESSION_STORAGE_KEY)}=${encodeURIComponent("v1:other-localhost-port")}; Path=/; Max-Age=3600; SameSite=Strict`;
        expect(arming.getSuppressedSnapshot()).toBe(false);

        // Exercise the late race synchronously when the stale control is still
        // enabled. The coordinator may instead converge first and disable the
        // trigger; both paths must preserve the durable Stop.
        if (!modeTriggerElement.disabled) {
          modeTriggerElement.click();
          await vi.waitFor(
            () => {
              const optionAvailable = Array.from(
                document.querySelectorAll<HTMLElement>('[role="option"]'),
              ).some((option) => option.textContent?.trim() === "Steady progress");
              expect(modeTriggerElement.disabled || optionAvailable).toBe(true);
            },
            { timeout: 8_000, interval: 16 },
          );
          const steadyProgressOption = Array.from(
            document.querySelectorAll<HTMLElement>('[role="option"]'),
          ).find((option) => option.textContent?.trim() === "Steady progress");
          if (!modeTriggerElement.disabled) {
            expect(steadyProgressOption).toBeTruthy();
            steadyProgressOption?.click();
          }
        }

        await expect
          .element(page.getByText("Emergency Stop all is blocking Auto Nudge in every thread."))
          .toBeInTheDocument();
        await expect.element(modeTrigger).toBeDisabled();
        expect(arming.getSuppressedSnapshot()).toBe(true);
        expect(document.cookie).toContain(
          `${encodeURIComponent(AUTO_NUDGE_SUPPRESSION_STORAGE_KEY)}=${encodeURIComponent("v1:other-localhost-port")}`,
        );
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.auto-nudge.configure",
          ),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("uses unconditional exact-thread Stop when mode or paid background execution is turned off", async () => {
      let snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-auto-nudge-stop" as MessageId,
        targetText: "cost-sensitive stop",
      });
      snapshot = setThreadAutoNudgeConfig(snapshot, THREAD_ID, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 17,
        mode: "steady-progress",
        prompt: "Keep this exact thread moving",
        backgroundContinuation: true,
        armedAt: isoAt(900),
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      try {
        await expandAutoNudgeControls();
        await page.getByRole("switch", { name: "Continue this thread in background" }).click();
        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.auto-nudge.stop" &&
                  request.threadId === THREAD_ID,
              ),
            ).toHaveLength(1);
          },
          { timeout: 8_000, interval: 16 },
        );
        await page.getByRole("combobox", { name: "Auto nudge mode" }).click();
        await page.getByRole("option", { name: "Off" }).click();
        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.auto-nudge.stop" &&
                  request.threadId === THREAD_ID,
              ),
            ).toHaveLength(2);
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.auto-nudge.configure" &&
              request.mode === "off",
          ),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps Emergency Stop latched while the saved-environment registry is not hydrated", async () => {
      await waitForSavedEnvironmentRegistryHydration();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-auto-nudge-emergency" as MessageId,
          targetText: "emergency stop",
        }),
      });

      try {
        await expandAutoNudgeControls();
        resetSavedEnvironmentRegistryStoreForTests();
        await page.getByRole("button", { name: "Emergency Stop all" }).click();
        await expect
          .element(page.getByRole("button", { name: "Allow Auto Nudge again" }))
          .toBeInTheDocument();
        await page.getByRole("button", { name: "Allow Auto Nudge again" }).click();
        await expect
          .element(page.getByText("Still stopping Auto Nudge threads"))
          .toBeInTheDocument();
        expect(getConfirmedAutoNudgeArming().getSuppressedSnapshot()).toBe(true);
      } finally {
        await mounted.cleanup();
        await waitForSavedEnvironmentRegistryHydration();
      }
    });

    it("keeps Emergency Stop latched while a saved environment is disconnected", async () => {
      await waitForSavedEnvironmentRegistryHydration();
      const savedEnvironmentId = EnvironmentId.make("environment-auto-nudge-offline");
      useSavedEnvironmentRegistryStore.setState({
        byId: {
          [savedEnvironmentId]: {
            environmentId: savedEnvironmentId,
            label: "Offline Auto Nudge environment",
            wsBaseUrl: "wss://offline.invalid/ws",
            httpBaseUrl: "https://offline.invalid",
            createdAt: NOW_ISO,
            lastConnectedAt: null,
          },
        },
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-auto-nudge-offline" as MessageId,
          targetText: "offline environment stop",
        }),
      });

      try {
        await expandAutoNudgeControls();
        await page.getByRole("button", { name: "Emergency Stop all" }).click();
        await page.getByRole("button", { name: "Allow Auto Nudge again" }).click();
        await expect
          .element(page.getByText(/known environment is disconnected or still hydrating/i))
          .toBeInTheDocument();
        expect(getConfirmedAutoNudgeArming().getSuppressedSnapshot()).toBe(true);
      } finally {
        await mounted.cleanup();
        resetSavedEnvironmentRegistryStoreForTests();
        await waitForSavedEnvironmentRegistryHydration();
      }
    });

    it("dispatches foreground Auto Nudge authority without a prompt or composer send", async () => {
      const completedTurnId = "turn-auto-nudge-foreground" as TurnId;
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-auto-nudge-dispatch" as MessageId,
        targetText: "foreground dispatch",
      });
      const baseThread = baseSnapshot.threads[0]!;
      let snapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: [
          {
            ...baseThread,
            latestTurn: {
              turnId: completedTurnId,
              state: "running" as const,
              requestedAt: isoAt(1_000),
              startedAt: isoAt(1_001),
              completedAt: null,
              assistantMessageId: null,
            },
            session: baseThread.session
              ? {
                  ...baseThread.session,
                  status: "running" as const,
                  activeTurnId: completedTurnId,
                  updatedAt: isoAt(1_001),
                }
              : null,
            updatedAt: isoAt(1_001),
          },
        ],
      };
      snapshot = setThreadAutoNudgeConfig(snapshot, THREAD_ID, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 22,
        mode: "steady-progress",
        prompt: "Server-sourced exact-thread prompt",
        // Foreground authority is bounded against the browser's live clock.
        // Keep this positive-path fixture freshly armed instead of coupling it
        // to the suite's fixed projection timestamp.
        armedAt: new Date(Date.now() - 1_000).toISOString(),
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      try {
        const runningThread = snapshot.threads[0]!;
        const completedThread: OrchestrationReadModel["threads"][number] = {
          ...runningThread,
          latestTurn: {
            ...runningThread.latestTurn!,
            state: "completed",
            completedAt: isoAt(1_010),
          },
          session: runningThread.session
            ? {
                ...runningThread.session,
                status: "ready",
                activeTurnId: null,
                updatedAt: isoAt(1_010),
              }
            : null,
          updatedAt: isoAt(1_010),
        };
        const transientlyBlockedThread: OrchestrationReadModel["threads"][number] = {
          ...completedThread,
          session: completedThread.session
            ? {
                ...completedThread.session,
                lastError: "Transient projection error",
              }
            : null,
        };
        fixture.snapshot = {
          ...snapshot,
          snapshotSequence: snapshot.snapshotSequence + 1,
          threads: [transientlyBlockedThread],
          updatedAt: isoAt(1_010),
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: {
            snapshotSequence: fixture.snapshot.snapshotSequence,
            thread: transientlyBlockedThread,
          },
        });
        await waitForLayout();
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.auto-nudge.dispatch",
          ),
        ).toBe(false);

        fixture.snapshot = {
          ...fixture.snapshot,
          snapshotSequence: fixture.snapshot.snapshotSequence + 1,
          threads: [completedThread],
          updatedAt: isoAt(1_011),
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: {
            snapshotSequence: fixture.snapshot.snapshotSequence,
            thread: completedThread,
          },
        });

        let dispatchRequest: NormalizedWsRpcRequestBody | undefined;
        await vi.waitFor(
          () => {
            dispatchRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.auto-nudge.dispatch",
            );
            expect(dispatchRequest).toBeDefined();
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(dispatchRequest).toMatchObject({
          type: "thread.auto-nudge.dispatch",
          threadId: THREAD_ID,
          expectedAuthorityRevision: 22,
          completedTurnId,
          dispatchSource: "foreground",
        });
        expect("prompt" in (dispatchRequest ?? {})).toBe(false);
        expect("message" in (dispatchRequest ?? {})).toBe(false);
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("reserves established-thread manual intent before Auto Nudge can reuse the completion", async () => {
      const completedTurnId = "turn-auto-nudge-manual-priority" as TurnId;
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-auto-nudge-manual-priority" as MessageId,
        targetText: "manual priority",
      });
      const baseThread = baseSnapshot.threads[0]!;
      let snapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: [
          {
            ...baseThread,
            latestTurn: {
              turnId: completedTurnId,
              state: "completed" as const,
              requestedAt: isoAt(1_000),
              startedAt: isoAt(1_001),
              completedAt: isoAt(1_010),
              assistantMessageId: null,
            },
            session: baseThread.session
              ? {
                  ...baseThread.session,
                  status: "ready" as const,
                  activeTurnId: null,
                  updatedAt: isoAt(1_010),
                }
              : null,
            updatedAt: isoAt(1_010),
          },
        ],
      };
      snapshot = setThreadAutoNudgeConfig(snapshot, THREAD_ID, {
        ...DEFAULT_THREAD_AUTO_NUDGE_CONFIG,
        authorityRevision: 23,
        mode: "steady-progress",
        prompt: "Server-sourced exact-thread prompt",
        armedAt: isoAt(1_000),
        baselineSettledTurnId: completedTurnId,
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Operator message wins");
        await waitForLayout();
        const sendButton = await waitForSendButton();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.manual-follow-up.reserve",
              ),
            ).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ),
        ).toBe(false);
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.auto-nudge.dispatch",
          ),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows runtime mode descriptions in the desktop composer access select", async () => {
      setDraftThreadWithoutWorktree();

      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
      });

      try {
        const runtimeModeSelect = await waitForButtonByText("Full access");
        runtimeModeSelect.click();

        expect((await waitForSelectItemContainingText("Supervised")).textContent).toContain(
          "Ask before commands and file changes",
        );

        const autoAcceptItem = await waitForSelectItemContainingText("Auto-accept edits");
        expect(autoAcceptItem.textContent).toContain("Auto-approve edits");
        expect((await waitForSelectItemContainingText("Full access")).textContent).toContain(
          "Allow commands and edits without prompts",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows a pointer cursor for the running stop button", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-stop-button-cursor" as MessageId,
          targetText: "stop button cursor target",
          sessionStatus: "running",
        }),
      });

      try {
        const stopButton = await waitForElement(
          () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
          "Unable to find stop generation button.",
        );

        expect(getComputedStyle(stopButton).cursor).toBe("pointer");
      } finally {
        await mounted.cleanup();
      }
    });

    it("hides the archive action when the pointer leaves a thread row", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-archive-hover-test" as MessageId,
          targetText: "archive hover target",
        }),
      });

      try {
        const threadRow = page.getByTestId(`thread-row-${THREAD_ID}`);

        await expect.element(threadRow).toBeInTheDocument();
        const archiveButton = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              `[data-testid="thread-archive-${THREAD_ID}"]`,
            ),
          "Unable to find archive button.",
        );
        const archiveAction = archiveButton.parentElement;
        expect(
          archiveAction,
          "Archive button should render inside a visibility wrapper.",
        ).not.toBeNull();
        expect(getComputedStyle(archiveAction!).opacity).toBe("0");

        await threadRow.hover();
        await vi.waitFor(
          () => {
            expect(getComputedStyle(archiveAction!).opacity).toBe("1");
          },
          { timeout: 4_000, interval: 16 },
        );

        await page.getByTestId("composer-editor").hover();
        await vi.waitFor(
          () => {
            expect(getComputedStyle(archiveAction!).opacity).toBe("0");
          },
          { timeout: 4_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("exposes the full thread title on the sidebar row tooltip", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-thread-tooltip-target" as MessageId,
          targetText: "thread tooltip target",
        }),
      });

      try {
        const threadTitle = page.getByTestId(`thread-title-${THREAD_ID}`);

        await expect.element(threadTitle).toBeInTheDocument();
        await threadTitle.hover();

        await vi.waitFor(
          () => {
            const tooltip = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
            expect(tooltip).not.toBeNull();
            expect(tooltip?.textContent).toContain(THREAD_TITLE);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows the confirm archive action after clicking the archive button", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-archive-confirm-test" as MessageId,
          targetText: "archive confirm target",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              confirmThreadArchive: true,
            },
          };
        },
      });

      try {
        const threadRow = page.getByTestId(`thread-row-${THREAD_ID}`);

        await expect.element(threadRow).toBeInTheDocument();
        await threadRow.hover();

        const archiveButton = page.getByTestId(`thread-archive-${THREAD_ID}`);
        await expect.element(archiveButton).toBeInTheDocument();
        await archiveButton.click();

        const confirmButton = page.getByTestId(`thread-archive-confirm-${THREAD_ID}`);
        await expect.element(confirmButton).toBeInTheDocument();
        await expect.element(confirmButton).toBeVisible();
      } finally {
        await mounted.cleanup();
      }
    });

    it("canonicalizes promoted draft threads to the server thread route", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-new-thread-test" as MessageId,
          targetText: "new thread selection test",
        }),
      });

      try {
        // Wait for the sidebar to render with the project.
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        // The route should change to a new draft thread ID.
        const newThreadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread UUID.",
        );
        const newDraftId = draftIdFromPath(newThreadPath);
        const newThreadId = draftThreadIdFor(newDraftId);

        // The composer editor should be present for the new draft thread.
        await waitForComposerEditor();

        // `thread.created` should only mark the draft as promoting; it should
        // not navigate away until the server thread has actual runtime state.
        await materializePromotedDraftThreadViaDomainEvent(newThreadId);
        expect(mounted.router.state.location.pathname).toBe(newThreadPath);
        await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();

        // Once the server thread starts, the route should canonicalize.
        await startPromotedServerThreadViaDomainEvent(newThreadId);
        await vi.waitFor(
          () => {
            expect(useComposerDraftStore.getState().draftThreadsByThreadKey[newDraftId]).toBe(
              undefined,
            );
          },
          { timeout: 8_000, interval: 16 },
        );

        // The route should switch to the canonical server thread path.
        await waitForURL(
          mounted.router,
          (path) => path === serverThreadPath(newThreadId),
          "Promoted drafts should canonicalize to the server thread route.",
        );

        // The composer should remain usable after canonicalization, regardless of
        // whether the promoted thread is still visibly empty or has already
        // entered the running state.
        await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("canonicalizes stale promoted draft routes to the server thread route", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-draft-hydration-race-test" as MessageId,
          targetText: "draft hydration race test",
        }),
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        const newThreadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread UUID.",
        );
        const newDraftId = draftIdFromPath(newThreadPath);
        const newThreadId = draftThreadIdFor(newDraftId);

        await promoteDraftThreadViaDomainEvent(newThreadId);

        await mounted.router.navigate({
          to: "/draft/$draftId",
          params: { draftId: newDraftId },
        });

        await waitForURL(
          mounted.router,
          (path) => path === serverThreadPath(newThreadId),
          "Stale promoted draft routes should canonicalize to the server thread path.",
        );

        await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("creates a fresh worktree draft from an existing worktree thread when the default mode is worktree", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...createSnapshotForTargetUser({
            targetMessageId: "msg-user-new-thread-worktree-default-test" as MessageId,
            targetText: "new thread worktree default test",
          }),
          threads: createSnapshotForTargetUser({
            targetMessageId: "msg-user-new-thread-worktree-default-test" as MessageId,
            targetText: "new thread worktree default test",
          }).threads.map((thread) =>
            thread.id === THREAD_ID
              ? Object.assign({}, thread, {
                  branch: "feature/existing",
                  worktreePath: "/repo/.t3/worktrees/existing",
                })
              : thread,
          ),
        },
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            settings: {
              ...nextFixture.serverConfig.settings,
              defaultThreadEnvMode: "worktree",
            },
          };
        },
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        const newThreadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should change to a new draft thread.",
        );
        const newDraftId = draftIdFromPath(newThreadPath);

        expect(useComposerDraftStore.getState().getDraftSession(newDraftId)).toMatchObject({
          envMode: "worktree",
          worktreePath: null,
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("creates a new draft instead of reusing a promoting draft thread", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-promoting-draft-new-thread-test" as MessageId,
          targetText: "promoting draft new thread test",
        }),
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        const firstDraftPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should change to the first draft thread.",
        );
        const firstDraftId = draftIdFromPath(firstDraftPath);
        const firstThreadId = draftThreadIdFor(firstDraftId);

        await materializePromotedDraftThreadViaDomainEvent(firstThreadId);
        expect(mounted.router.state.location.pathname).toBe(firstDraftPath);

        await newThreadButton.click();

        const secondDraftPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path) && path !== firstDraftPath,
          "Route should change to a second draft thread instead of reusing the promoting draft.",
        );
        expect(draftIdFromPath(secondDraftPath)).not.toBe(firstDraftId);
      } finally {
        await mounted.cleanup();
      }
    });

    it("snapshots sticky codex settings into a new draft thread", async () => {
      useComposerDraftStore.setState({
        stickyModelSelectionByProvider: {
          [ProviderInstanceId.make("codex")]: createModelSelection(
            ProviderInstanceId.make("codex"),
            "gpt-5.3-codex",
            [
              { id: "reasoningEffort", value: "medium" },
              { id: "fastMode", value: true },
            ],
          ),
        },
        stickyActiveProvider: ProviderInstanceId.make("codex"),
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-sticky-codex-traits-test" as MessageId,
          targetText: "sticky codex traits test",
        }),
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        const newThreadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread UUID.",
        );
        const newDraftId = draftIdFromPath(newThreadPath);

        // `toMatchObject` matches objects loosely (extras ignored) but compares
        // arrays strictly, so wrap `options` in `arrayContaining` to keep the
        // assertion focused on sticky `fastMode` carrying over without asserting
        // on exactly which other options are preserved.
        expect(composerDraftFor(newDraftId)).toMatchObject({
          modelSelectionByProvider: {
            codex: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.3-codex",
              options: expect.arrayContaining([{ id: "fastMode", value: true }]),
            },
          },
          activeProvider: "codex",
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("hydrates the provider alongside a sticky claude model", async () => {
      useComposerDraftStore.setState({
        stickyModelSelectionByProvider: {
          [ProviderInstanceId.make("claudeAgent")]: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-4-6",
            [
              { id: "effort", value: "max" },
              { id: "fastMode", value: true },
            ],
          ),
        },
        stickyActiveProvider: ProviderInstanceId.make("claudeAgent"),
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-sticky-claude-model-test" as MessageId,
          targetText: "sticky claude model test",
        }),
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        const newThreadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new sticky claude draft thread UUID.",
        );
        const newDraftId = draftIdFromPath(newThreadPath);

        expect(composerDraftFor(newDraftId)).toMatchObject({
          modelSelectionByProvider: {
            claudeAgent: createModelSelection(
              ProviderInstanceId.make("claudeAgent"),
              "claude-opus-4-6",
              [
                { id: "effort", value: "max" },
                { id: "fastMode", value: true },
              ],
            ),
          },
          activeProvider: "claudeAgent",
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("falls back to defaults when no sticky composer settings exist", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-default-codex-traits-test" as MessageId,
          targetText: "default codex traits test",
        }),
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        const newThreadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread UUID.",
        );
        const newDraftId = draftIdFromPath(newThreadPath);

        expect(composerDraftFor(newDraftId)).toBe(undefined);
      } finally {
        await mounted.cleanup();
      }
    });

    it("prefers draft state over sticky composer settings and defaults", async () => {
      useComposerDraftStore.setState({
        stickyModelSelectionByProvider: {
          [ProviderInstanceId.make("codex")]: createModelSelection(
            ProviderInstanceId.make("codex"),
            "gpt-5.3-codex",
            [
              { id: "reasoningEffort", value: "medium" },
              { id: "fastMode", value: true },
            ],
          ),
        },
        stickyActiveProvider: ProviderInstanceId.make("codex"),
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-draft-codex-traits-precedence-test" as MessageId,
          targetText: "draft codex traits precedence test",
        }),
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();

        await newThreadButton.click();

        const threadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a sticky draft thread UUID.",
        );
        const draftId = draftIdFromPath(threadPath);

        // See the note on the sibling sticky-codex test: arrays match strictly
        // under `toMatchObject`, so use `arrayContaining` to keep the assertion
        // scoped to the sticky trait (`fastMode`) that must carry over.
        expect(composerDraftFor(draftId)).toMatchObject({
          modelSelectionByProvider: {
            codex: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.3-codex",
              options: expect.arrayContaining([{ id: "fastMode", value: true }]),
            },
          },
          activeProvider: "codex",
        });

        useComposerDraftStore.getState().setModelSelection(
          draftId,
          createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "low" },
            { id: "fastMode", value: true },
          ]),
        );

        await newThreadButton.click();

        await waitForURL(
          mounted.router,
          (path) => path === threadPath,
          "New-thread should reuse the existing project draft thread.",
        );
        expect(composerDraftFor(draftId)).toMatchObject({
          modelSelectionByProvider: {
            codex: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
              { id: "reasoningEffort", value: "low" },
              { id: "fastMode", value: true },
            ]),
          },
          activeProvider: "codex",
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("creates a new thread from the global chat.new shortcut", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-chat-shortcut-test" as MessageId,
          targetText: "chat shortcut test",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "chat.new",
                shortcut: {
                  key: "o",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: true,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
              {
                command: "thread.jump.1",
                shortcut: {
                  key: "1",
                  metaKey: true,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: false,
                },
              },
              {
                command: "modelPicker.jump.1",
                shortcut: {
                  key: "1",
                  metaKey: true,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: false,
                },
                whenAst: { type: "identifier", name: "modelPickerOpen" },
              },
            ],
          };
        },
      });

      try {
        await waitForNewThreadShortcutLabel();
        await waitForServerConfigToApply();
        const composerEditor = await waitForComposerEditor();
        composerEditor.focus();
        await waitForLayout();
        await triggerChatNewShortcutUntilPath(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread UUID from the shortcut.",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not consume chat.new when there is no project context", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createProjectlessSnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "chat.new",
                shortcut: {
                  key: "o",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: true,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        dispatchChatNewShortcut();
        await waitForLayout();

        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID));
        expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toHaveLength(
          0,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("renders the configurable shortcut and runs a command from the sidebar trigger", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-shortcut-test" as MessageId,
          targetText: "command palette shortcut test",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await expect
          .element(palette.getByText("New thread in Project", { exact: true }))
          .toBeInTheDocument();
        await palette.getByText("New thread in Project", { exact: true }).click();

        await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread UUID from the command palette.",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("filters command palette results as the user types", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-search-test" as MessageId,
          targetText: "command palette search test",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await page.getByPlaceholder("Search commands, projects, and threads...").fill("settings");
        await expect
          .element(palette.getByText("Open settings", { exact: true }))
          .toBeInTheDocument();
        await expect
          .element(palette.getByText("New thread in Project", { exact: true }))
          .not.toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("adds a project from browse mode with Enter when no directory is highlighted", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-add-project-enter" as MessageId,
          targetText: "command palette add project enter",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Development/") {
              return {
                parentPath: "~/Development/",
                entries: [
                  { name: "alpha", fullPath: "~/Development/alpha" },
                  { name: "beta", fullPath: "~/Development/beta" },
                ],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Development", fullPath: "~/Development" }],
            };
          }

          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }

          return undefined;
        },
      });

      try {
        await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Add project", { exact: true }).click();
        await palette.getByText("Local folder", { exact: true }).click();

        const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
        await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/");
        await expect.element(palette.getByText("alpha", { exact: true })).toBeInTheDocument();

        await expect
          .element(palette.getByRole("button", { name: "Add (Enter)" }))
          .toBeInTheDocument();

        await dispatchInputKey(browseInput, { key: "Enter" });

        await vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  workspaceRoot?: string;
                  title?: string;
                }
              | undefined;

            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "project.create",
              workspaceRoot: "~/Development",
              title: "Development",
            });
          },
          { timeout: 8_000, interval: 16 },
        );

        await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread after adding a project with Enter.",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("hides unavailable source control providers in the add project source picker", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-add-project-source-filter" as MessageId,
          targetText: "command palette add project source filter",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.serverDiscoverSourceControl) {
            return {
              versionControlSystems: [],
              sourceControlProviders: [
                {
                  kind: "github",
                  label: "GitHub",
                  executable: "gh",
                  status: "available",
                  version: Option.some("gh version 2.0.0"),
                  installHint: "Install GitHub CLI.",
                  detail: Option.none(),
                  auth: {
                    status: "authenticated",
                    account: Option.some("cafe"),
                    host: Option.some("github.com"),
                    detail: Option.none(),
                  },
                },
                {
                  kind: "gitlab",
                  label: "GitLab",
                  executable: "glab",
                  status: "missing",
                  version: Option.none(),
                  installHint: "Install GitLab CLI.",
                  detail: Option.none(),
                  auth: {
                    status: "unknown",
                    account: Option.none(),
                    host: Option.none(),
                    detail: Option.none(),
                  },
                },
                {
                  kind: "bitbucket",
                  label: "Bitbucket",
                  executable: "Bitbucket REST API",
                  status: "available",
                  version: Option.none(),
                  installHint: "Set Bitbucket API token environment variables.",
                  detail: Option.none(),
                  auth: {
                    status: "unauthenticated",
                    account: Option.none(),
                    host: Option.some("bitbucket.org"),
                    detail: Option.some("Bitbucket token is not configured."),
                  },
                },
                {
                  kind: "azure-devops",
                  label: "Azure DevOps",
                  executable: "az",
                  status: "missing",
                  version: Option.none(),
                  installHint: "Install Azure CLI.",
                  detail: Option.none(),
                  auth: {
                    status: "unknown",
                    account: Option.none(),
                    host: Option.none(),
                    detail: Option.none(),
                  },
                },
              ],
            };
          }

          return undefined;
        },
      });

      try {
        await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Add project", { exact: true }).click();
        await expect
          .element(palette.getByText("Local folder", { exact: true }))
          .toBeInTheDocument();
        await expect.element(palette.getByText("Git URL", { exact: true })).toBeInTheDocument();
        await expect
          .element(palette.getByText("GitHub repository", { exact: true }))
          .toBeInTheDocument();
        await expect
          .element(palette.getByText("GitLab repository", { exact: true }))
          .not.toBeInTheDocument();
        await expect
          .element(palette.getByText("Bitbucket repository", { exact: true }))
          .not.toBeInTheDocument();
        await expect
          .element(palette.getByText("Azure DevOps repository", { exact: true }))
          .not.toBeInTheDocument();
        await expect
          .element(palette.getByText("Setup Required", { exact: true }))
          .not.toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows clone destination controls after resolving an add project repository", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-add-project-remote" as MessageId,
          targetText: "command palette add project remote",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Development/") {
              return {
                parentPath: "~/Development",
                entries: [],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Development", fullPath: "~/Development" }],
            };
          }

          if (body._tag === WS_METHODS.sourceControlLookupRepository) {
            return {
              provider: "github",
              nameWithOwner: "t3-oss/t3-env",
              url: "https://github.com/t3-oss/t3-env",
              sshUrl: "git@github.com:t3-oss/t3-env.git",
            };
          }

          if (body._tag === WS_METHODS.sourceControlCloneRepository) {
            return {
              cwd: body.destinationPath,
              remoteUrl: body.remoteUrl,
              repository: null,
            };
          }

          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }

          return undefined;
        },
      });

      try {
        await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Add project", { exact: true }).click();
        await palette.getByText("GitHub repository", { exact: true }).click();

        const repositoryInput = await waitForCommandPaletteInput(
          "Enter GitHub repository (owner/repo)",
        );
        await page.getByPlaceholder("Enter GitHub repository (owner/repo)").fill("t3-oss/t3-env");
        await dispatchInputKey(repositoryInput, { key: "Enter" });

        await vi.waitFor(
          () => {
            const clonePathInput = document.querySelector<HTMLInputElement>(
              'input[placeholder="Enter path (e.g. ~/projects/my-app)"]',
            );
            expect(clonePathInput?.value).toBe("~/t3-env");
            expect(document.body.textContent).toContain("Repository");
            expect(document.body.textContent).toContain("t3-oss/t3-env");
            expect(document.body.textContent).toContain("https://github.com/t3-oss/t3-env");
            expect(document.body.textContent).toContain("Select parent folder");
            expect(document.body.textContent).toContain("Clone");
          },
          { timeout: 8_000, interval: 16 },
        );

        await page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)").fill("~/Development/");
        const clonePathInput = await waitForCommandPaletteInput(
          "Enter path (e.g. ~/projects/my-app)",
        );
        await dispatchInputKey(clonePathInput, { key: "Enter" });

        await vi.waitFor(
          () => {
            const cloneRequest = wsRequests.find(
              (request) => request._tag === WS_METHODS.sourceControlCloneRepository,
            ) as { destinationPath?: string; remoteUrl?: string } | undefined;
            expect(cloneRequest).toMatchObject({
              remoteUrl: "git@github.com:t3-oss/t3-env.git",
              destinationPath: "~/Development/t3-env",
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("opens add project browse mode from the sidebar add button", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-sidebar-add-project-trigger" as MessageId,
          targetText: "sidebar add project trigger",
        }),
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            return {
              parentPath: "~/",
              entries: [{ name: "Development", fullPath: "~/Development" }],
            };
          }

          return undefined;
        },
      });

      try {
        await waitForServerConfigToApply();

        await page.getByTestId("sidebar-add-project-trigger").click();

        const palette = page.getByTestId("command-palette");
        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Local folder", { exact: true }).click();

        const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
        await expect.element(browseInput).toHaveValue("~/");

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === WS_METHODS.filesystemBrowse && request.partialPath === "~/",
              ),
            ).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("starts add project browse mode from the configured base directory", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-sidebar-add-project-custom-base-dir" as MessageId,
          targetText: "sidebar add project custom base directory",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            settings: {
              ...nextFixture.serverConfig.settings,
              addProjectBaseDirectory: "~/Development",
            },
          };
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Development/") {
              return {
                parentPath: "~/Development/",
                entries: [{ name: "codething", fullPath: "~/Development/codething" }],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Development", fullPath: "~/Development" }],
            };
          }

          return undefined;
        },
      });

      try {
        await waitForServerConfigToApply();

        await page.getByTestId("sidebar-add-project-trigger").click();

        const palette = page.getByTestId("command-palette");
        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Local folder", { exact: true }).click();

        const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
        await expect.element(browseInput).toHaveValue("~/Development/");

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === WS_METHODS.filesystemBrowse &&
                  request.partialPath === "~/Development/",
              ),
            ).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows create-folder affordances for missing project paths", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-create-missing-project" as MessageId,
          targetText: "command palette create missing project",
        }),
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Desktop/") {
              return {
                parentPath: "~/Desktop/",
                entries: [{ name: "existing", fullPath: "~/Desktop/existing" }],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Desktop", fullPath: "~/Desktop" }],
            };
          }

          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }

          return undefined;
        },
      });

      try {
        await waitForServerConfigToApply();
        const palette = page.getByTestId("command-palette");
        await page.getByTestId("sidebar-add-project-trigger").click();

        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Local folder", { exact: true }).click();
        const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
        await page
          .getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER)
          .fill("~/Desktop/fresh-project");

        await expect
          .element(palette.getByRole("button", { name: "Create & Add (Enter)" }))
          .toBeInTheDocument();
        await expect.element(palette.getByText("Will create this folder")).not.toBeInTheDocument();

        await dispatchInputKey(browseInput, { key: "Enter" });

        await vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  workspaceRoot?: string;
                  title?: string;
                  createWorkspaceRootIfMissing?: boolean;
                }
              | undefined;

            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "project.create",
              workspaceRoot: "~/Desktop/fresh-project",
              title: "fresh-project",
              createWorkspaceRootIfMissing: true,
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not show create affordances for an existing directory with a trailing slash", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-existing-trailing-directory" as MessageId,
          targetText: "command palette existing trailing directory",
        }),
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Development/codex/") {
              return {
                parentPath: "~/Development/codex/",
                entries: [{ name: "Codex.app", fullPath: "~/Development/codex/Codex.app" }],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Development", fullPath: "~/Development" }],
            };
          }

          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }

          return undefined;
        },
      });

      try {
        await waitForServerConfigToApply();
        const palette = page.getByTestId("command-palette");
        await page.getByTestId("sidebar-add-project-trigger").click();

        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Local folder", { exact: true }).click();
        const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
        await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/codex/");

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === WS_METHODS.filesystemBrowse &&
                  request.partialPath === "~/Development/codex/",
              ),
            ).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );

        await expect
          .element(palette.getByRole("button", { name: "Add (Enter)" }))
          .toBeInTheDocument();
        await expect
          .element(palette.getByRole("button", { name: "Create & Add (Enter)" }))
          .not.toBeInTheDocument();

        await dispatchInputKey(browseInput, { key: "Enter" });

        await vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  workspaceRoot?: string;
                  title?: string;
                }
              | undefined;

            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "project.create",
              workspaceRoot: "~/Development/codex",
              title: "codex",
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("picks a local project from the native file manager", async () => {
      const pickFolder = vi.fn().mockResolvedValue("/Users/julius/Projects/finder-picked");

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-add-project-file-manager" as MessageId,
          targetText: "command palette add project file manager",
        }),
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Applications/") {
              return {
                parentPath: "~/Applications/",
                entries: [{ name: "Utilities", fullPath: "~/Applications/Utilities" }],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Applications", fullPath: "~/Applications" }],
            };
          }

          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }

          return undefined;
        },
      });

      try {
        await waitForServerConfigToApply();
        window.desktopBridge = {
          pickFolder,
          setTheme: vi.fn().mockResolvedValue(undefined),
        } as unknown as NonNullable<typeof window.desktopBridge>;

        await page.getByTestId("sidebar-add-project-trigger").click();

        const palette = page.getByTestId("command-palette");
        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Local folder", { exact: true }).click();
        const browseInput = palette.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER);
        await browseInput.fill("~/Applications/access");

        const fileManagerLabel = isMacPlatform(navigator.platform)
          ? "Open in Finder"
          : navigator.platform.toLowerCase().startsWith("win")
            ? "Open in Explorer"
            : "Open in Files";
        await palette.getByRole("button", { name: fileManagerLabel }).click();

        await vi.waitFor(
          () => {
            expect(pickFolder).toHaveBeenCalledWith({ initialPath: "~/Applications" });
          },
          { timeout: 8_000, interval: 16 },
        );

        await vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  workspaceRoot?: string;
                  title?: string;
                }
              | undefined;

            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "project.create",
              workspaceRoot: "/Users/julius/Projects/finder-picked",
              title: "finder-picked",
            });
          },
          { timeout: 8_000, interval: 16 },
        );

        await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread after adding a project from the native file manager.",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("adds a project from browse mode with Mod+Enter when a directory is highlighted", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-add-project-mod-enter" as MessageId,
          targetText: "command palette add project mod enter",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Development/") {
              return {
                parentPath: "~/Development/",
                entries: [
                  { name: "alpha", fullPath: "~/Development/alpha" },
                  { name: "beta", fullPath: "~/Development/beta" },
                ],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Development", fullPath: "~/Development" }],
            };
          }

          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }

          return undefined;
        },
      });

      try {
        await waitForServerConfigToApply();
        await waitForCommandPaletteShortcutLabel();
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Add project", { exact: true }).click();
        await palette.getByText("Local folder", { exact: true }).click();

        const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
        await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/");
        await expect.element(palette.getByText("alpha", { exact: true })).toBeInTheDocument();

        await dispatchInputKey(browseInput, { key: "ArrowDown" });

        const addButtonLabel = isMacPlatform(navigator.platform)
          ? "Add (\u2318 Enter)"
          : "Add (Ctrl Enter)";
        await vi.waitFor(
          () => {
            const legendEntries = getCommandPaletteLegendEntries();
            expect(legendEntries).toContain("Enter Select");
          },
          { timeout: 8_000, interval: 16 },
        );
        await expect
          .element(palette.getByRole("button", { name: addButtonLabel }))
          .toBeInTheDocument();

        await dispatchInputKey(browseInput, {
          key: "Enter",
          metaKey: isMacPlatform(navigator.platform),
          ctrlKey: !isMacPlatform(navigator.platform),
        });

        await vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  workspaceRoot?: string;
                  title?: string;
                }
              | undefined;

            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "project.create",
              workspaceRoot: "~/Development",
              title: "Development",
            });
          },
          { timeout: 8_000, interval: 16 },
        );

        await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread after adding a project with Mod+Enter.",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps project-context thread matches available when searching by project name", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithSecondaryProject(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        await waitForCommandPaletteShortcutLabel();
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await page.getByPlaceholder("Search commands, projects, and threads...").fill("docs");
        await expect.element(palette.getByText("Docs Portal", { exact: true })).toBeInTheDocument();
        await expect
          .element(palette.getByText("Release checklist", { exact: true }))
          .toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("searches projects by path and opens the latest thread for that project", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithSecondaryProject(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            settings: {
              ...nextFixture.serverConfig.settings,
              defaultThreadEnvMode: "worktree",
            },
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        await waitForCommandPaletteShortcutLabel();
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await page
          .getByPlaceholder("Search commands, projects, and threads...")
          .fill("clients/docs");
        await expect.element(palette.getByText("Docs Portal", { exact: true })).toBeInTheDocument();
        await expect
          .element(palette.getByText("/repo/clients/docs-portal", { exact: true }))
          .toBeInTheDocument();
        await palette.getByText("Docs Portal", { exact: true }).click();

        const nextPath = await waitForURL(
          mounted.router,
          (path) => path === serverThreadPath("thread-secondary-project" as ThreadId),
          "Route should have changed to the latest thread for the selected project.",
        );
        expect(nextPath).toBe(serverThreadPath("thread-secondary-project" as ThreadId));
        expect(
          useComposerDraftStore
            .getState()
            .getDraftThread(threadRefFor("thread-secondary-project" as ThreadId)),
        ).toBeNull();
      } finally {
        await mounted.cleanup();
      }
    });

    it("creates a new thread from project search when no active project thread exists", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithSecondaryProject({ includeSecondaryThread: false }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            settings: {
              ...nextFixture.serverConfig.settings,
              defaultThreadEnvMode: "worktree",
            },
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        await waitForCommandPaletteShortcutLabel();
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await page
          .getByPlaceholder("Search commands, projects, and threads...")
          .fill("clients/docs");
        await expect.element(palette.getByText("Docs Portal", { exact: true })).toBeInTheDocument();
        await expect
          .element(palette.getByText("/repo/clients/docs-portal", { exact: true }))
          .toBeInTheDocument();
        await palette.getByText("Docs Portal", { exact: true }).click();

        const nextPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new draft thread UUID from the project search result.",
        );
        const nextDraftId = draftIdFromPath(nextPath);
        const draftThread = useComposerDraftStore.getState().getDraftSession(nextDraftId);
        expect(draftThread?.projectId).toBe(SECOND_PROJECT_ID);
        expect(draftThread?.envMode).toBe("worktree");
      } finally {
        await mounted.cleanup();
      }
    });

    it("filters archived threads out of command palette search results", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithSecondaryProject(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        await waitForCommandPaletteShortcutLabel();
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await page
          .getByPlaceholder("Search commands, projects, and threads...")
          .fill("docs-archive");
        await expect
          .element(palette.getByText("Archived Docs Notes", { exact: true }))
          .not.toBeInTheDocument();
      } finally {
        await mounted.cleanup();
      }
    });

    it("creates a fresh draft after the previous draft thread is promoted", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-promoted-draft-shortcut-test" as MessageId,
          targetText: "promoted draft shortcut test",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "chat.new",
                shortcut: {
                  key: "o",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: true,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      try {
        const newThreadButton = page.getByTestId("new-thread-button");
        await expect.element(newThreadButton).toBeInTheDocument();
        await waitForServerConfigToApply();
        await newThreadButton.click();

        const promotedThreadPath = await waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a promoted draft thread UUID.",
        );
        const promotedDraftId = draftIdFromPath(promotedThreadPath);
        const promotedThreadId = draftThreadIdFor(promotedDraftId);

        await promoteDraftThreadViaDomainEvent(promotedThreadId);
        await waitForURL(
          mounted.router,
          (path) => path === serverThreadPath(promotedThreadId),
          "Promoted drafts should canonicalize to the server thread route before a fresh draft is created.",
        );
        await vi.waitFor(
          () => {
            expect(useComposerDraftStore.getState().getDraftThread(promotedDraftId)).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );
        const composerEditor = await waitForComposerEditor();
        composerEditor.focus();
        await waitForLayout();

        const freshThreadPath = await triggerChatNewShortcutUntilPath(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path) && path !== promotedThreadPath,
          "Shortcut should create a fresh draft instead of reusing the promoted thread.",
        );
        expect(freshThreadPath).not.toBe(promotedThreadPath);
      } finally {
        await mounted.cleanup();
      }
    });
  }

  if (chatViewBrowserPart === "layout") {
    it("shows Claude resume closures with an active turn across thread snapshot refresh", async () => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-claude-resume" as MessageId,
        targetText: "Resume this conversation",
        provider: "claudeAgent",
      });
      const baseThread = snapshot.threads[0]!;
      const turnId = "turn-claude-resume-active" as TurnId;
      const activeWork = {
        id: EventId.make("claude-resume-active-work"),
        kind: "tool.completed",
        summary: "Read workspace",
        tone: "tool" as const,
        payload: {},
        turnId,
        createdAt: isoAt(132),
      };
      const activeThread: OrchestrationReadModel["threads"][number] = {
        ...baseThread,
        latestTurn: {
          turnId,
          state: "running",
          requestedAt: isoAt(130),
          startedAt: isoAt(131),
          completedAt: null,
          assistantMessageId: null,
        },
        session: { ...baseThread.session!, status: "running", activeTurnId: turnId },
        messages: baseThread.messages.slice(-2),
        activities: [activeWork],
      };
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: { ...snapshot, threads: [activeThread] },
      });
      const closure = {
        id: EventId.make("claude-resume-closure"),
        kind: "task.completed",
        summary: "Task closed during session resume",
        tone: "info" as const,
        payload: { reason: "unfinished_at_resume", status: "stopped", detail: "Prior agent" },
        turnId: null,
        createdAt: isoAt(133),
      };
      const closureLabel = page.getByText(closure.summary, { exact: true });

      try {
        await expect.element(page.getByText(activeWork.summary, { exact: true })).toBeVisible();
        await expect.element(closureLabel).not.toBeInTheDocument();

        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: 2,
            eventId: EventId.make("claude-resume-closure-event"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: closure.createdAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.activity-appended",
            payload: { threadId: THREAD_ID, activity: closure },
          },
        });
        await expect.element(closureLabel).toBeVisible();
        expect(document.querySelector(`[data-timeline-row-id="${closure.id}"]`)).toBeTruthy();

        const refreshedClosure = {
          ...closure,
          payload: { ...closure.payload, detail: "Refreshed prior agent" },
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: {
            snapshotSequence: 3,
            thread: { ...activeThread, activities: [activeWork, refreshedClosure] },
          },
        });
        await expect.element(page.getByText(/Refreshed prior agent/)).toBeVisible();
        await expect.element(closureLabel).toHaveLength(1);
      } finally {
        await mounted.cleanup();
      }
    });

    it("bounds the ambient legibility scrim to the prompt width", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-ambient-scrim-layout" as MessageId,
          targetText: "ambient scrim layout",
        }),
      });

      try {
        const scrim = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-chat-manuscript-scrim="true"]'),
          "Unable to find the ambient manuscript scrim.",
        );
        const composer = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-chat-composer-form="true"]'),
          "Unable to find the chat composer.",
        );

        expect(scrim.getAttribute("aria-hidden")).toBe("true");
        expect(scrim.classList.contains("pointer-events-none")).toBe(true);
        expect(scrim.classList.contains("cafe-composer-width")).toBe(true);
        expect(scrim.classList.contains("z-0")).toBe(true);

        const scrimBounds = scrim.getBoundingClientRect();
        const composerBounds = composer.getBoundingClientRect();
        expect(Math.abs(scrimBounds.left - composerBounds.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(scrimBounds.width - composerBounds.width)).toBeLessThanOrEqual(1);
      } finally {
        await mounted.cleanup();
      }
    });

    it("hides prompt automation controls by default without removing the composer", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-composer-automation-hidden" as MessageId,
          targetText: "composer automation hidden",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              showComposerThreadAutomationControls: false,
            },
          };
        },
      });

      try {
        expect(
          document.querySelector('[data-composer-thread-automation-controls="true"]'),
        ).toBeNull();
        expect(document.querySelector('[data-chat-composer-form="true"]')).toBeTruthy();
      } finally {
        await mounted.cleanup();
      }
    });

    it("centers Auto Nudge and Idle Thread Guard over the composer in responsive order", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-composer-automation-layout" as MessageId,
          targetText: "composer automation layout",
        }),
      });

      try {
        const controls = await waitForElement(
          () =>
            document.querySelector<HTMLElement>(
              '[data-composer-thread-automation-controls="true"]',
            ),
          "Unable to find the composer automation controls.",
        );
        const composer = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-chat-composer-form="true"]'),
          "Unable to find the chat composer.",
        );
        const autoNudge = controls.querySelector<HTMLElement>('[data-auto-nudge-control="true"]');
        const idleGuard = controls.querySelector<HTMLElement>(
          '[data-idle-thread-guard-control="true"]',
        );

        expect(autoNudge).toBeTruthy();
        expect(idleGuard).toBeTruthy();
        expect(controls.classList.contains("mx-auto")).toBe(true);
        expect(controls.classList.contains("w-full")).toBe(true);
        expect(controls.classList.contains("cafe-composer-width")).toBe(true);
        expect(controls.classList.contains("grid-cols-1")).toBe(true);
        expect(controls.classList.contains("sm:grid-cols-2")).toBe(true);
        expect(Array.from(controls.children)).toEqual([autoNudge, idleGuard]);

        const controlsBounds = controls.getBoundingClientRect();
        const composerBounds = composer.getBoundingClientRect();
        const autoNudgeBounds = autoNudge!.getBoundingClientRect();
        const idleGuardBounds = idleGuard!.getBoundingClientRect();

        expect(Math.abs(controlsBounds.left - composerBounds.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(controlsBounds.width - composerBounds.width)).toBeLessThanOrEqual(1);
        expect(autoNudgeBounds.left).toBeLessThan(idleGuardBounds.left);
        expect(Math.abs(autoNudgeBounds.top - idleGuardBounds.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(autoNudgeBounds.width - idleGuardBounds.width)).toBeLessThanOrEqual(1);

        controls
          .querySelector<HTMLButtonElement>('button[aria-label="Expand Auto Nudge controls"]')!
          .click();
        controls
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Expand Idle Thread Guard controls"]',
          )!
          .click();

        await vi.waitFor(() => {
          expect(autoNudge!.dataset.autoNudgeExpanded).toBe("true");
          expect(idleGuard!.dataset.idleThreadGuardExpanded).toBe("true");
          expect(
            controls.querySelector('button[aria-label="Collapse Auto Nudge controls"]'),
          ).toBeTruthy();
          expect(
            controls.querySelector('button[aria-label="Collapse Idle Thread Guard controls"]'),
          ).toBeTruthy();
        });

        const expandedAutoNudgeBounds = autoNudge!.getBoundingClientRect();
        const expandedIdleGuardBounds = idleGuard!.getBoundingClientRect();
        expect(
          Math.abs(expandedAutoNudgeBounds.width - expandedIdleGuardBounds.width),
        ).toBeLessThanOrEqual(1);
        expect(expandedIdleGuardBounds.right).toBeLessThanOrEqual(controlsBounds.right + 1);
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps Plan / Workflow inline when desktop presentation is narrower than 980px", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-persistent-desktop-plan-panel" as MessageId,
          targetText: "persistent desktop plan panel",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              mobileOptimizedPresentation: false,
            },
          };
        },
      });

      try {
        expect(document.querySelector('[data-chat-presentation="desktop"]')).toBeTruthy();

        await page.getByRole("button", { name: "Plan / Workflow" }).click();

        const closePanelButton = await waitForElement(
          () => document.querySelector<HTMLElement>('[aria-label="Close Plan and Workflow panel"]'),
          "Unable to find the open Plan / Workflow panel.",
        );
        expect(closePanelButton.closest('[data-slot="sheet-popup"]')).toBeNull();

        await page.getByRole("heading", { name: THREAD_TITLE }).click();

        expect(document.querySelector('[aria-label="Close Plan and Workflow panel"]')).toBeTruthy();
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps Plan / Workflow in a sheet for mobile presentation", async () => {
      useUiStateStore.setState({
        threadPlanSidebarOpenById: { [THREAD_KEY]: true },
      });
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-mobile-plan-sheet" as MessageId,
          targetText: "mobile plan sheet",
        }),
      });

      try {
        expect(document.querySelector('[data-chat-presentation="mobile"]')).toBeTruthy();
        const closePanelButton = await waitForElement(
          () => document.querySelector<HTMLElement>('[aria-label="Close Plan and Workflow panel"]'),
          "Unable to find the mobile Plan / Workflow panel.",
        );
        expect(closePanelButton.closest('[data-slot="sheet-popup"]')).toBeTruthy();
      } finally {
        await mounted.cleanup();
      }
    });

    it("toggles persisted mobile chat presentation and Rain without reshaping desktop navigation", async () => {
      const initialMatrixSettings = {
        fallingEffectsEnabled: false,
        fallingEffectKind: "snow" as const,
        fallingEffectMatrixBaseFontSize: 29,
        fallingEffectMatrixColorMode: "rainbow" as const,
        fallingEffectMatrixColorCycleSpeed: 6.25,
        fallingEffectMatrixMotionMode: "walk-forward" as const,
        fallingEffectMatrixWalkStartFontSize: 8,
        fallingEffectMatrixWalkEndFontSize: 66,
        fallingEffectSpeed: 3.5,
        fallingEffectDensity: 2.25,
      };
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-mobile-presentation-toggle" as MessageId,
          targetText: "mobile presentation toggle",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              ...initialMatrixSettings,
              mobileOptimizedPresentation: false,
            },
          };
        },
        resolveRpc: (body) => {
          if (body._tag !== WS_METHODS.serverUpdateClientSettings) return undefined;
          const patch = body.patch as Partial<typeof fixture.serverConfig.clientSettings>;
          const clientSettings = {
            ...fixture.serverConfig.clientSettings,
            ...patch,
          };
          fixture.serverConfig = {
            ...fixture.serverConfig,
            clientSettings,
          };
          return clientSettings;
        },
      });

      try {
        const toggle = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-testid="composer-presentation-toggle"]',
            ),
          "Unable to find presentation toggle beside the composer.",
        );
        const targetBounds = toggle.getBoundingClientRect();
        expect(targetBounds.width).toBeGreaterThanOrEqual(44);
        expect(targetBounds.height).toBeGreaterThanOrEqual(44);
        expect(toggle.getAttribute("aria-pressed")).toBe("false");
        expect(toggle.dataset.effectiveMobileLayout).toBe("false");
        expect(toggle.dataset.mobilePresentationSource).toBe("responsive");
        expect(
          document
            .querySelector('[data-slot="sidebar-wrapper"]')
            ?.getAttribute("data-mobile-layout"),
        ).toBe("false");
        expect(document.querySelector('[data-desktop-run-context="true"]')).toBeTruthy();
        const inputBar = document.querySelector<HTMLElement>('[data-chat-input-bar="true"]');
        expect(getComputedStyle(inputBar!).paddingLeft).toBe("20px");

        toggle.click();

        await vi.waitFor(
          () => {
            expect(toggle.getAttribute("aria-pressed")).toBe("true");
            expect(
              document
                .querySelector('[data-slot="sidebar-wrapper"]')
                ?.getAttribute("data-mobile-layout"),
            ).toBe("false");
            expect(
              document
                .querySelector('[data-slot="sidebar-wrapper"]')
                ?.getAttribute("data-mobile-optimized-presentation"),
            ).toBe("true");
            expect(document.querySelector('[data-chat-presentation="mobile"]')).toBeTruthy();
            expect(document.querySelector('[data-mobile-run-context="true"]')).toBeTruthy();
            expect(document.querySelector('[data-desktop-run-context="true"]')).toBeNull();
            expect(getComputedStyle(inputBar!).paddingLeft).toBe("12px");
            expect(
              document
                .querySelector<HTMLElement>('[data-slot="sidebar-container"]')
                ?.getClientRects().length,
            ).toBeGreaterThan(0);
            expect(document.querySelector('[data-slot="sidebar"][data-mobile="true"]')).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );

        const enabledSettings = getServerConfig()?.clientSettings;
        expect(enabledSettings).toMatchObject({
          ...initialMatrixSettings,
          mobileOptimizedPresentation: false,
          fallingEffectsEnabled: true,
          fallingEffectKind: "rain",
        });
        await vi.waitFor(() => {
          expect(readBrowserClientSettings()?.mobileOptimizedPresentation).toBe(true);
        });
        const clientSettingsRequests = wsRequests.filter(
          (request) => request._tag === WS_METHODS.serverUpdateClientSettings,
        );
        expect(clientSettingsRequests).toHaveLength(1);
        expect(clientSettingsRequests[0]?.patch).toEqual({
          fallingEffectsEnabled: true,
          fallingEffectKind: "rain",
        });
        expect(clientSettingsRequests[0]?.patch).not.toHaveProperty("mobileOptimizedPresentation");

        toggle.click();

        await vi.waitFor(
          () => {
            expect(toggle.getAttribute("aria-pressed")).toBe("false");
            expect(
              document
                .querySelector('[data-slot="sidebar-wrapper"]')
                ?.getAttribute("data-mobile-layout"),
            ).toBe("false");
            expect(document.querySelector('[data-chat-presentation="desktop"]')).toBeTruthy();
            expect(document.querySelector('[data-mobile-run-context="true"]')).toBeNull();
            expect(document.querySelector('[data-desktop-run-context="true"]')).toBeTruthy();
          },
          { timeout: 8_000, interval: 16 },
        );

        expect(getServerConfig()?.clientSettings).toMatchObject({
          ...initialMatrixSettings,
          mobileOptimizedPresentation: false,
          fallingEffectsEnabled: true,
          fallingEffectKind: "rain",
        });
        await vi.waitFor(() => {
          expect(readBrowserClientSettings()?.mobileOptimizedPresentation).toBe(false);
        });
        expect(
          wsRequests.filter((request) => request._tag === WS_METHODS.serverUpdateClientSettings),
        ).toHaveLength(1);
        expect(
          wsRequests.some((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps natural phone reflow independent from the explicit Rain-enabling authority", async () => {
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-natural-mobile-presentation" as MessageId,
          targetText: "natural mobile presentation",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              mobileOptimizedPresentation: false,
              fallingEffectsEnabled: false,
              fallingEffectKind: "snow",
            },
          };
        },
      });

      try {
        const toggle = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-testid="composer-presentation-toggle"]',
            ),
          "Unable to find presentation toggle on a naturally narrow screen.",
        );

        expect(toggle.getAttribute("aria-pressed")).toBe("false");
        expect(toggle.getAttribute("aria-label")).toBe(
          "Mobile layout is active for this screen; switch to Mobile optimized presentation",
        );
        expect(toggle.dataset.effectiveMobileLayout).toBe("true");
        expect(toggle.dataset.mobilePresentationSource).toBe("viewport");
        expect(
          document
            .querySelector('[data-slot="sidebar-wrapper"]')
            ?.getAttribute("data-mobile-layout"),
        ).toBe("true");
        expect(getServerConfig()?.clientSettings).toMatchObject({
          mobileOptimizedPresentation: false,
          fallingEffectsEnabled: false,
          fallingEffectKind: "snow",
        });
        expect(readBrowserClientSettings()).toBeNull();
        expect(
          wsRequests.some((request) => request._tag === WS_METHODS.serverUpdateClientSettings),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("uses the diff sheet on a wide viewport with a renderer-local mobile override", async () => {
      writeBrowserClientSettings({
        ...DEFAULT_CLIENT_SETTINGS,
        mobileOptimizedPresentation: true,
      });
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        initialPath: `/${LOCAL_ENVIRONMENT_ID}/${THREAD_ID}?diff=1`,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-wide-mobile-diff-sheet" as MessageId,
          targetText: "wide mobile diff sheet",
        }),
      });

      try {
        await vi.waitFor(
          () => {
            expect(
              document
                .querySelector('[data-slot="sidebar-wrapper"]')
                ?.getAttribute("data-mobile-layout"),
            ).toBe("false");
            expect(document.querySelector('[data-chat-presentation="mobile"]')).toBeTruthy();
            const diffSheet = Array.from(
              document.querySelectorAll<HTMLElement>('[data-slot="sheet-popup"]'),
            ).find(
              (popup) =>
                popup.textContent?.includes("Current changes") ||
                popup.querySelector('[aria-label="Loading diff viewer..."]') !== null,
            );
            expect(diffSheet?.getClientRects().length).toBeGreaterThan(0);
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(getServerConfig()?.clientSettings.mobileOptimizedPresentation).toBe(false);
        expect(
          wsRequests.some((request) => request._tag === WS_METHODS.serverUpdateClientSettings),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps keyboard-desktop composer autofocus when wide mobile presentation is enabled", async () => {
      const secondThreadId = "thread-wide-mobile-autofocus-second" as ThreadId;
      writeBrowserClientSettings({
        ...DEFAULT_CLIENT_SETTINGS,
        mobileOptimizedPresentation: true,
      });
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: addThreadToSnapshot(
          createSnapshotForTargetUser({
            targetMessageId: "msg-user-wide-mobile-autofocus" as MessageId,
            targetText: "wide mobile autofocus",
          }),
          secondThreadId,
        ),
      });

      try {
        await vi.waitFor(
          () => {
            expect(
              document
                .querySelector('[data-slot="sidebar-wrapper"]')
                ?.getAttribute("data-mobile-layout"),
            ).toBe("false");
            expect(document.querySelector('[data-chat-presentation="mobile"]')).toBeTruthy();
          },
          { timeout: 8_000, interval: 16 },
        );
        const firstEditor = await waitForComposerEditor();
        firstEditor.blur();
        expect(document.activeElement).not.toBe(firstEditor);

        await mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: secondThreadId,
          },
        });
        await waitForURL(
          mounted.router,
          (pathname) => pathname.endsWith(`/${secondThreadId}`),
          "Wide mobile presentation did not navigate to the second thread.",
        );

        await vi.waitFor(
          () => {
            expect(document.activeElement).toBe(
              document.querySelector<HTMLElement>('[data-testid="composer-editor"]'),
            );
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("describes disabling an explicit override accurately on a naturally narrow screen", async () => {
      writeBrowserClientSettings({
        ...DEFAULT_CLIENT_SETTINGS,
        mobileOptimizedPresentation: true,
      });
      const mounted = await mountChatView({
        viewport: COMPACT_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-narrow-mobile-disable-label" as MessageId,
          targetText: "narrow mobile disable label",
        }),
      });

      try {
        const toggle = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-testid="composer-presentation-toggle"]',
            ),
          "Unable to find the enabled presentation toggle on a naturally narrow screen.",
        );
        await vi.waitFor(() => {
          expect(toggle.getAttribute("aria-pressed")).toBe("true");
          expect(toggle.getAttribute("aria-label")).toBe(
            "Turn off Mobile optimized presentation for this screen",
          );
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("overlays selected-project telemetry without reserving message-timeline height", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithLongProposedPlan(),
      });

      try {
        const expand = document.querySelector<HTMLButtonElement>(
          'button[aria-label="Expand Resources"]',
        );
        expand?.click();
        const panel = await waitForElement(
          () =>
            document.querySelector<HTMLElement>('[aria-label="Selected project system telemetry"]'),
          "Unable to find selected-project telemetry panel.",
        );
        const slot = panel.closest<HTMLElement>('[data-project-telemetry-slot="true"]');
        const timeline = slot?.nextElementSibling as HTMLElement | null;
        const chatAnchor = slot?.parentElement;

        expect(slot).toBeTruthy();
        expect(timeline).toBeTruthy();
        expect(chatAnchor).toBeTruthy();
        expect(getComputedStyle(slot!).position).toBe("absolute");
        expect(timeline?.getBoundingClientRect().top).toBe(chatAnchor?.getBoundingClientRect().top);
        expect(timeline?.getBoundingClientRect().height).toBe(
          chatAnchor?.getBoundingClientRect().height,
        );
        expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(
          chatAnchor?.getBoundingClientRect().right ?? 0,
        );
        expect(panel.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          chatAnchor?.getBoundingClientRect().bottom ?? 0,
        );
        await vi.waitFor(() => {
          expect(
            wsRequests.some(
              (request) =>
                request._tag === WS_METHODS.serverGetProjectSystemTelemetry &&
                request.projectId === PROJECT_ID,
            ),
          ).toBe(true);
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps long proposed plans lightweight until the user expands them", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithLongProposedPlan(),
      });

      try {
        await waitForElement(
          () =>
            Array.from(document.querySelectorAll("button")).find(
              (button) => button.textContent?.trim() === "Expand plan",
            ) as HTMLButtonElement | null,
          "Unable to find Expand plan button.",
        );

        expect(document.body.textContent).not.toContain("deep hidden detail only after expand");

        const expandButton = await waitForElement(
          () =>
            Array.from(document.querySelectorAll("button")).find(
              (button) => button.textContent?.trim() === "Expand plan",
            ) as HTMLButtonElement | null,
          "Unable to find Expand plan button.",
        );
        expandButton.click();

        await vi.waitFor(
          () => {
            expect(document.body.textContent).toContain("deep hidden detail only after expand");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("uses the active worktree path when saving a proposed plan to the workspace", async () => {
      const snapshot = createSnapshotWithLongProposedPlan();
      const threads = snapshot.threads.slice();
      const targetThreadIndex = threads.findIndex((thread) => thread.id === THREAD_ID);
      const targetThread = targetThreadIndex >= 0 ? threads[targetThreadIndex] : undefined;
      if (targetThread) {
        threads[targetThreadIndex] = {
          ...targetThread,
          worktreePath: "/repo/worktrees/plan-thread",
        };
      }

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads,
        },
      });

      try {
        const planActionsButton = await waitForElement(
          () => document.querySelector<HTMLButtonElement>('button[aria-label="Plan actions"]'),
          "Unable to find proposed plan actions button.",
        );
        planActionsButton.click();

        const saveToWorkspaceItem = await waitForElement(
          () =>
            (Array.from(document.querySelectorAll('[data-slot="menu-item"]')).find(
              (item) => item.textContent?.trim() === "Save to workspace",
            ) ?? null) as HTMLElement | null,
          'Unable to find "Save to workspace" menu item.',
        );
        saveToWorkspaceItem.click();

        await vi.waitFor(
          () => {
            expect(document.body.textContent).toContain(
              "Enter a path relative to /repo/worktrees/plan-thread.",
            );
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps pending-question footer actions inside the composer after a real resize", async () => {
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput(),
      });

      try {
        const firstOption = await waitForButtonContainingText("Tight");
        firstOption.click();

        await waitForButtonByText("Previous");
        await waitForButtonByText("Submit answers");

        await mounted.setContainerSize(COMPACT_FOOTER_VIEWPORT);
        await expectComposerActionsContained();
      } finally {
        await mounted.cleanup();
      }
    });

    it("submits pending user input after the final option selection resolves the draft answers", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput(),
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        const firstOption = await waitForButtonContainingText("Tight");
        firstOption.click();

        const finalOption = await waitForButtonContainingText("Conservative");
        finalOption.click();

        await vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.user-input.respond",
            ) as
              | {
                  _tag: string;
                  type?: string;
                  requestId?: string;
                  answers?: Record<string, unknown>;
                }
              | undefined;

            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "thread.user-input.respond",
              requestId: "req-browser-user-input",
              answers: {
                scope: "Tight",
                risk: "Conservative",
              },
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps plan follow-up footer actions fused and aligned after a real resize", async () => {
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotWithPlanFollowUpPrompt(),
      });

      try {
        const footer = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-chat-composer-footer="true"]'),
          "Unable to find composer footer.",
        );
        const initialModelPicker = await waitForElement(
          findComposerProviderModelPicker,
          "Unable to find provider model picker.",
        );
        const initialModelLabel = initialModelPicker.textContent;
        const initialImplementButton = await waitForButtonByText("Implement");
        const initialImplementWidth = initialImplementButton.getBoundingClientRect().width;

        await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              'button[aria-label="Implementation actions"]',
            ),
          "Unable to find implementation actions trigger.",
        );

        await mounted.setContainerSize({
          width: 440,
          height: WIDE_FOOTER_VIEWPORT.height,
        });
        await expectComposerActionsContained();

        const implementButton = await waitForButtonByText("Implement");
        const implementActionsButton = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              'button[aria-label="Implementation actions"]',
            ),
          "Unable to find implementation actions trigger.",
        );

        await vi.waitFor(
          () => {
            const implementRect = implementButton.getBoundingClientRect();
            const implementActionsRect = implementActionsButton.getBoundingClientRect();
            const compactModelPicker = findComposerProviderModelPicker();
            expect(compactModelPicker).toBeTruthy();

            const modelRect = compactModelPicker!.getBoundingClientRect();
            const footerRect = footer.getBoundingClientRect();

            expect(Math.abs(implementRect.right - implementActionsRect.left)).toBeLessThanOrEqual(
              1,
            );
            expect(Math.abs(implementRect.top - implementActionsRect.top)).toBeLessThanOrEqual(1);
            expect(Math.abs(implementRect.width - initialImplementWidth)).toBeLessThanOrEqual(1);
            // Model labels can move to the next row so the complete name stays visible.
            expect(compactModelPicker!.textContent).toBe(initialModelLabel);
            expect(modelRect.left).toBeGreaterThanOrEqual(footerRect.left);
            expect(modelRect.right).toBeLessThanOrEqual(footerRect.right);
            expect(
              modelRect.right <= implementRect.left || modelRect.bottom <= implementRect.top,
            ).toBe(true);
            expect(modelRect.bottom).toBeLessThanOrEqual(footerRect.bottom);
            expect(compactModelPicker!.scrollWidth).toBeLessThanOrEqual(
              compactModelPicker!.clientWidth + 1,
            );
          },
          { timeout: 8_000, interval: 16 },
        );
        if (import.meta.env.VITE_CAPTURE_COMPOSER === "1") {
          await page.screenshot({
            path: "../../../../docs/pr-assets/player-composer/composer-plan-440.png",
          });
        }
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the wide desktop follow-up layout expanded when the footer still fits", async () => {
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotWithPlanFollowUpPrompt({
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.3-codex-spark",
          },
          planMarkdown:
            "# Imaginary Long-Range Plan: Club Code Adaptive Orchestration and Safe-Delay Execution Initiative",
        }),
      });

      try {
        await waitForButtonByText("Implement");

        await vi.waitFor(
          () => {
            const footer = document.querySelector<HTMLElement>(
              '[data-chat-composer-footer="true"]',
            );
            const actions = document.querySelector<HTMLElement>(
              '[data-chat-composer-actions="right"]',
            );

            expect(footer?.dataset.chatComposerFooterCompact).toBe("false");
            expect(actions?.dataset.chatComposerPrimaryActionsCompact).toBe("false");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("compacts the footer when a wide desktop follow-up layout starts overflowing", async () => {
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotWithPlanFollowUpPrompt({
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.3-codex-spark",
          },
          planMarkdown:
            "# Imaginary Long-Range Plan: Club Code Adaptive Orchestration and Safe-Delay Execution Initiative",
        }),
      });

      try {
        await waitForButtonByText("Implement");

        await mounted.setContainerSize({
          width: 804,
          height: WIDE_FOOTER_VIEWPORT.height,
        });

        await expectComposerActionsContained();

        await vi.waitFor(
          () => {
            const footer = document.querySelector<HTMLElement>(
              '[data-chat-composer-footer="true"]',
            );
            const actions = document.querySelector<HTMLElement>(
              '[data-chat-composer-actions="right"]',
            );

            expect(footer?.dataset.chatComposerFooterCompact).toBe("true");
            expect(actions?.dataset.chatComposerPrimaryActionsCompact).toBe("true");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the slash-command menu visible above the composer", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-menu-target" as MessageId,
          targetText: "command menu thread",
        }),
      });

      try {
        await waitForComposerEditor();
        await page.getByTestId("composer-editor").fill("/");

        const menuItem = await waitForComposerMenuItem("slash:model");
        const composerForm = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-chat-composer-form="true"]'),
          "Unable to find composer form.",
        );

        await vi.waitFor(
          () => {
            const menuRect = menuItem.getBoundingClientRect();
            const composerRect = composerForm.getBoundingClientRect();
            const hitTarget = document.elementFromPoint(
              menuRect.left + menuRect.width / 2,
              menuRect.top + menuRect.height / 2,
            );

            expect(menuRect.width).toBeGreaterThan(0);
            expect(menuRect.height).toBeGreaterThan(0);
            expect(menuRect.bottom).toBeLessThanOrEqual(composerRect.bottom);
            expect(hitTarget instanceof Element && menuItem.contains(hitTarget)).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("opens the model picker when selecting /model", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-model-command-target" as MessageId,
          targetText: "model command thread",
        }),
      });

      try {
        await waitForComposerEditor();
        await page.getByTestId("composer-editor").fill("/mod");

        const menuItem = await waitForComposerMenuItem("slash:model");
        await menuItem.click();

        await vi.waitFor(() => {
          expect(document.querySelector(".model-picker-list")).not.toBeNull();
          expect(findComposerProviderModelPicker()?.textContent).not.toContain("/model");
        });

        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve());
          });
        });

        await vi.waitFor(() => {
          const searchInput = document.querySelector<HTMLInputElement>(
            'input[placeholder="Search models..."]',
          );
          expect(searchInput).not.toBeNull();
          expect(document.activeElement).toBe(searchInput);
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("toggles the model picker and shows jump keys immediately from the shortcut", async () => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-model-picker-shortcut-target" as MessageId,
        targetText: "model picker shortcut thread",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          projects: snapshot.projects.map((project) =>
            project.id === PROJECT_ID
              ? Object.assign({}, project, {
                  defaultModelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                })
              : project,
          ),
          threads: snapshot.threads.map((thread) =>
            thread.id === THREAD_ID
              ? Object.assign({}, thread, {
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                })
              : thread,
          ),
        },
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "modelPicker.toggle",
                shortcut: {
                  key: "m",
                  metaKey: false,
                  ctrlKey: true,
                  shiftKey: true,
                  altKey: false,
                  modKey: false,
                },
              },
              {
                command: "thread.jump.1",
                shortcut: {
                  key: "1",
                  metaKey: false,
                  ctrlKey: true,
                  shiftKey: false,
                  altKey: false,
                  modKey: false,
                },
              },
              {
                command: "modelPicker.jump.1",
                shortcut: {
                  key: "1",
                  metaKey: false,
                  ctrlKey: true,
                  shiftKey: false,
                  altKey: false,
                  modKey: false,
                },
                whenAst: { type: "identifier", name: "modelPickerOpen" },
              },
            ],
            providers: [
              {
                ...nextFixture.serverConfig.providers[0]!,
                models: [
                  {
                    slug: "gpt-5.1-codex-max",
                    name: "GPT-5.1 Codex Max",
                    isCustom: false,
                    capabilities: createModelCapabilities({
                      optionDescriptors: [
                        { id: "fastMode", label: "Fast Mode", type: "boolean" as const },
                      ],
                    }),
                  },
                  {
                    slug: "gpt-5.3-codex",
                    name: "GPT-5.3 Codex",
                    isCustom: false,
                    capabilities: createModelCapabilities({
                      optionDescriptors: [
                        { id: "fastMode", label: "Fast Mode", type: "boolean" as const },
                      ],
                    }),
                  },
                  {
                    slug: "gpt-5.4",
                    name: "GPT-5.4",
                    isCustom: false,
                    capabilities: createModelCapabilities({
                      optionDescriptors: [
                        { id: "fastMode", label: "Fast Mode", type: "boolean" as const },
                      ],
                    }),
                  },
                ],
              },
            ],
          };
        },
      });

      try {
        await waitForServerConfigToApply();
        await waitForComposerEditor();

        const initialPath = mounted.router.state.location.pathname;
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "m",
            ctrlKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );

        await vi.waitFor(() => {
          expect(document.querySelector(".model-picker-list")).not.toBeNull();
        });

        const jumpLabel = isMacPlatform(navigator.platform) ? "⌃1" : "Ctrl+1";
        await vi.waitFor(() => {
          expect(
            Array.from(
              document.querySelectorAll<HTMLElement>('.model-picker-list [data-slot="kbd"]'),
            ).some((element) => element.textContent?.trim() === jumpLabel),
          ).toBe(true);
        });
        expect(mounted.router.state.location.pathname).toBe(initialPath);

        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "m",
            ctrlKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );

        await vi.waitFor(() => {
          expect(document.querySelector(".model-picker-list")).toBeNull();
        });
      } finally {
        releaseModShortcut("Control");
        await mounted.cleanup();
      }
    });

    it("shows a tooltip with the skill description when hovering a skill pill", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-skill-tooltip-target" as MessageId,
          targetText: "skill tooltip thread",
        }),
        configureFixture: (nextFixture) => {
          const provider = nextFixture.serverConfig.providers[0];
          if (!provider) {
            throw new Error("Expected default provider in test fixture.");
          }
          (
            provider as {
              skills: ServerConfig["providers"][number]["skills"];
            }
          ).skills = [
            {
              name: "agent-browser",
              displayName: "Agent Browser",
              description: "Open pages, click around, and inspect web apps.",
              path: "/Users/test/.agents/skills/agent-browser/SKILL.md",
              enabled: true,
            },
          ];
        },
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "use the $agent-browser ");
        await waitForComposerText("use the $agent-browser ");

        await waitForElement(
          () => document.querySelector<HTMLElement>('[data-composer-skill-chip="true"]'),
          "Unable to find rendered composer skill chip.",
        );
        await page.getByText("Agent Browser").hover();

        await vi.waitFor(
          () => {
            const tooltip = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
            expect(tooltip).not.toBeNull();
            expect(tooltip?.textContent).toContain(
              "Open pages, click around, and inspect web apps.",
            );
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });
  }
});
