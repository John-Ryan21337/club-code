import {
  type VcsStatusResult,
  type VcsStatusStreamEvent,
  type LocalApi,
  ORCHESTRATION_WS_METHODS,
  type ClientSettingsPatch,
  type ServerSettingsPatch,
  WS_METHODS,
} from "@cafecode/contracts";
import { applyGitStatusStreamEvent } from "@cafecode/shared/git";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { dispatchIdempotentCommandWithTransportRetry } from "./idempotentDispatch";
import { type WsRpcProtocolClient } from "./protocol";
import { resetWsReconnectBackoff } from "./wsConnectionState";
import { WsTransport } from "./wsTransport";

type RpcTag = keyof WsRpcProtocolClient & string;
type RpcMethod<TTag extends RpcTag> = WsRpcProtocolClient[TTag];
type RpcInput<TTag extends RpcTag> = Parameters<RpcMethod<TTag>>[0];

interface StreamSubscriptionOptions {
  readonly onResubscribe?: () => void;
  readonly onStreamEnd?: () => void;
  readonly retryNonTransportErrors?: boolean;
}

type RpcUnaryMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer TSuccess, any, any>
    ? (input: RpcInput<TTag>) => Promise<TSuccess>
    : never;

type RpcUnaryNoArgMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer TSuccess, any, any>
    ? () => Promise<TSuccess>
    : never;

type RpcStreamMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer TEvent, any, any>
    ? (listener: (event: TEvent) => void, options?: StreamSubscriptionOptions) => () => void
    : never;

type RpcInputStreamMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer TEvent, any, any>
    ? (
        input: RpcInput<TTag>,
        listener: (event: TEvent) => void,
        options?: StreamSubscriptionOptions,
      ) => () => void
    : never;

export interface WsRpcClient {
  readonly dispose: () => Promise<void>;
  readonly reconnect: () => Promise<void>;
  readonly isHeartbeatFresh: () => boolean;
  readonly agentBrowser: {
    readonly grant: RpcUnaryMethod<typeof WS_METHODS.agentBrowserGrant>;
    readonly revoke: RpcUnaryMethod<typeof WS_METHODS.agentBrowserRevoke>;
    readonly poll: RpcUnaryMethod<typeof WS_METHODS.agentBrowserPoll>;
    readonly complete: RpcUnaryMethod<typeof WS_METHODS.agentBrowserComplete>;
  };
  readonly projects: {
    readonly searchEntries: RpcUnaryMethod<typeof WS_METHODS.projectsSearchEntries>;
    readonly writeFile: RpcUnaryMethod<typeof WS_METHODS.projectsWriteFile>;
  };
  readonly filesystem: {
    readonly browse: RpcUnaryMethod<typeof WS_METHODS.filesystemBrowse>;
  };
  readonly workspaceObservatory: {
    readonly tree: RpcUnaryMethod<typeof WS_METHODS.workspaceObservatoryTree>;
    readonly readFile: RpcUnaryMethod<typeof WS_METHODS.workspaceObservatoryReadFile>;
    readonly databases: RpcUnaryMethod<typeof WS_METHODS.workspaceObservatoryDatabases>;
    readonly tables: RpcUnaryMethod<typeof WS_METHODS.workspaceObservatoryTables>;
    readonly rows: RpcUnaryMethod<typeof WS_METHODS.workspaceObservatoryRows>;
    readonly activity: RpcUnaryMethod<typeof WS_METHODS.workspaceObservatoryActivity>;
  };
  readonly sourceControl: {
    readonly lookupRepository: RpcUnaryMethod<typeof WS_METHODS.sourceControlLookupRepository>;
    readonly cloneRepository: RpcUnaryMethod<typeof WS_METHODS.sourceControlCloneRepository>;
  };
  readonly shell: {
    readonly openInEditor: (input: {
      readonly cwd: Parameters<LocalApi["shell"]["openInEditor"]>[0];
      readonly editor: Parameters<LocalApi["shell"]["openInEditor"]>[1];
    }) => ReturnType<LocalApi["shell"]["openInEditor"]>;
    readonly openTerminal: (input: {
      readonly cwd: Parameters<LocalApi["shell"]["openTerminal"]>[0];
    }) => ReturnType<LocalApi["shell"]["openTerminal"]>;
  };
  readonly vcs: {
    readonly pull: RpcUnaryMethod<typeof WS_METHODS.vcsPull>;
    readonly refreshStatus: RpcUnaryMethod<typeof WS_METHODS.vcsRefreshStatus>;
    readonly workingTreeDiff: RpcUnaryMethod<typeof WS_METHODS.vcsWorkingTreeDiff>;
    readonly onStatus: (
      input: RpcInput<typeof WS_METHODS.subscribeVcsStatus>,
      listener: (status: VcsStatusResult) => void,
      options?: StreamSubscriptionOptions,
    ) => () => void;
    readonly listRefs: RpcUnaryMethod<typeof WS_METHODS.vcsListRefs>;
    readonly createWorktree: RpcUnaryMethod<typeof WS_METHODS.vcsCreateWorktree>;
    readonly removeWorktree: RpcUnaryMethod<typeof WS_METHODS.vcsRemoveWorktree>;
    readonly createRef: RpcUnaryMethod<typeof WS_METHODS.vcsCreateRef>;
    readonly switchRef: RpcUnaryMethod<typeof WS_METHODS.vcsSwitchRef>;
    readonly init: RpcUnaryMethod<typeof WS_METHODS.vcsInit>;
  };
  readonly git: {
    readonly resolvePullRequest: RpcUnaryMethod<typeof WS_METHODS.gitResolvePullRequest>;
    readonly preparePullRequestThread: RpcUnaryMethod<
      typeof WS_METHODS.gitPreparePullRequestThread
    >;
  };
  readonly server: {
    readonly suggestNextPrompt: RpcUnaryMethod<typeof WS_METHODS.serverSuggestNextPrompt>;
    readonly codexExperimental: RpcUnaryMethod<typeof WS_METHODS.codexExperimental>;
    readonly codexThreadAttachments: RpcUnaryMethod<typeof WS_METHODS.codexThreadAttachments>;
    readonly getConfig: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetConfig>;
    readonly interpretAtmosphereCommand: RpcUnaryMethod<
      typeof WS_METHODS.serverInterpretAtmosphereCommand
    >;
    /**
     * Refresh provider snapshots. Pass `{ instanceId }` to refresh a single
     * configured instance; add `usageOnly: true` for its account/rate-limit
     * metadata only. Add `force: true` only for an explicit user refresh.
     * Pass no argument (or `{}`) to refresh all.
     */
    readonly refreshProviders: (
      input?: RpcInput<typeof WS_METHODS.serverRefreshProviders>,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverRefreshProviders>>;
    /**
     * Redeem one usage-limit reset credit. Irreversible — call only from an
     * explicit operator action, and reuse `attemptId` when retrying that same
     * action so the backend cannot spend a second credit.
     */
    readonly consumeProviderRateLimitResetCredit: RpcUnaryMethod<
      typeof WS_METHODS.serverConsumeProviderRateLimitResetCredit
    >;
    readonly loginProvider: RpcUnaryMethod<typeof WS_METHODS.serverLoginProvider>;
    readonly checkProviderAccess: RpcUnaryMethod<typeof WS_METHODS.serverCheckProviderAccess>;
    readonly updateProvider: RpcUnaryMethod<typeof WS_METHODS.serverUpdateProvider>;
    readonly restartProviderRuntime: RpcUnaryMethod<typeof WS_METHODS.serverRestartProviderRuntime>;
    readonly openSystemPromptFile: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverOpenSystemPromptFile
    >;
    readonly upsertKeybinding: RpcUnaryMethod<typeof WS_METHODS.serverUpsertKeybinding>;
    readonly removeKeybinding: RpcUnaryMethod<typeof WS_METHODS.serverRemoveKeybinding>;
    readonly getSettings: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetSettings>;
    readonly updateSettings: (
      patch: ServerSettingsPatch,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverUpdateSettings>>;
    readonly getClientSettings: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetClientSettings>;
    readonly updateClientSettings: (
      patch: ClientSettingsPatch,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverUpdateClientSettings>>;
    readonly getHardwareLightingStatus: RpcUnaryNoArgMethod<
      typeof WS_METHODS.hardwareLightingGetStatus
    >;
    readonly refreshHardwareLighting: RpcUnaryNoArgMethod<
      typeof WS_METHODS.hardwareLightingRefresh
    >;
    readonly applyHardwareLightingFrame: RpcUnaryMethod<
      typeof WS_METHODS.hardwareLightingApplyFrame
    >;
    readonly discoverSourceControl: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverDiscoverSourceControl
    >;
    readonly getTraceDiagnostics: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetTraceDiagnostics>;
    readonly getProcessDiagnostics: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverGetProcessDiagnostics
    >;
    readonly getProjectSystemTelemetry: RpcUnaryMethod<
      typeof WS_METHODS.serverGetProjectSystemTelemetry
    >;
    readonly getProcessResourceHistory: RpcUnaryMethod<
      typeof WS_METHODS.serverGetProcessResourceHistory
    >;
    readonly getRuntimeLayerDiagnostics: RpcUnaryMethod<
      typeof WS_METHODS.serverGetRuntimeLayerDiagnostics
    >;
    readonly signalProcess: RpcUnaryMethod<typeof WS_METHODS.serverSignalProcess>;
    readonly subscribeConfig: RpcStreamMethod<typeof WS_METHODS.subscribeServerConfig>;
    readonly subscribeLifecycle: RpcStreamMethod<typeof WS_METHODS.subscribeServerLifecycle>;
    readonly subscribeAuthAccess: RpcStreamMethod<typeof WS_METHODS.subscribeAuthAccess>;
    readonly getUsageStats: RpcUnaryNoArgMethod<typeof WS_METHODS.usageStatsGet>;
    readonly subscribeUsageStats: RpcStreamMethod<typeof WS_METHODS.subscribeUsageStats>;
  };
  readonly orchestration: {
    readonly dispatchCommand: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.dispatchCommand>;
    readonly getArchivedShellSnapshot: RpcUnaryNoArgMethod<
      typeof ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot
    >;
    readonly getDeletedShellSnapshot: RpcUnaryNoArgMethod<
      typeof ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot
    >;
    readonly getThreadAgentConversations: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.getThreadAgentConversations
    >;
    readonly getThreadTurnActivityPage: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage
    >;
    readonly getThreadTurnWorkLogPresence: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence
    >;
    readonly hardDeleteThread: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.hardDeleteThread>;
    readonly repairAssistantMessageFromProviderJournal: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal
    >;
    readonly repairThreadAssistantMessages: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages
    >;
    readonly subscribeShell: RpcStreamMethod<typeof ORCHESTRATION_WS_METHODS.subscribeShell>;
    readonly subscribeThread: RpcInputStreamMethod<typeof ORCHESTRATION_WS_METHODS.subscribeThread>;
  };
}

export function createWsRpcClient(transport: WsTransport): WsRpcClient {
  return {
    dispose: () => transport.dispose(),
    reconnect: async () => {
      resetWsReconnectBackoff();
      await transport.reconnect();
    },
    isHeartbeatFresh: () => transport.isHeartbeatFresh(),
    agentBrowser: {
      grant: (input) => transport.request((client) => client[WS_METHODS.agentBrowserGrant](input)),
      revoke: (input) =>
        transport.request((client) => client[WS_METHODS.agentBrowserRevoke](input)),
      poll: (input) => transport.request((client) => client[WS_METHODS.agentBrowserPoll](input)),
      complete: (input) =>
        transport.request((client) => client[WS_METHODS.agentBrowserComplete](input)),
    },
    projects: {
      searchEntries: (input) =>
        transport.request((client) => client[WS_METHODS.projectsSearchEntries](input)),
      writeFile: (input) =>
        transport.request((client) => client[WS_METHODS.projectsWriteFile](input)),
    },
    filesystem: {
      browse: (input) => transport.request((client) => client[WS_METHODS.filesystemBrowse](input)),
    },
    workspaceObservatory: {
      tree: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceObservatoryTree](input).pipe(
            Effect.mapError((cause) => new Error(cause.message)),
          ),
        ),
      readFile: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceObservatoryReadFile](input).pipe(
            Effect.mapError((cause) => new Error(cause.message)),
          ),
        ),
      databases: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceObservatoryDatabases](input).pipe(
            Effect.mapError((cause) => new Error(cause.message)),
          ),
        ),
      tables: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceObservatoryTables](input).pipe(
            Effect.mapError((cause) => new Error(cause.message)),
          ),
        ),
      rows: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceObservatoryRows](input).pipe(
            Effect.mapError((cause) => new Error(cause.message)),
          ),
        ),
      activity: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceObservatoryActivity](input).pipe(
            Effect.mapError((cause) => new Error(cause.message)),
          ),
        ),
    },
    sourceControl: {
      lookupRepository: (input) =>
        transport.request((client) => client[WS_METHODS.sourceControlLookupRepository](input)),
      cloneRepository: (input) =>
        transport.request((client) => client[WS_METHODS.sourceControlCloneRepository](input)),
    },
    shell: {
      openInEditor: (input) =>
        transport.request((client) => client[WS_METHODS.shellOpenInEditor](input)),
      openTerminal: (input) =>
        transport.request((client) => client[WS_METHODS.shellOpenTerminal](input)),
    },
    vcs: {
      pull: (input) => transport.request((client) => client[WS_METHODS.vcsPull](input)),
      refreshStatus: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRefreshStatus](input)),
      workingTreeDiff: (input) =>
        transport.request((client) => client[WS_METHODS.vcsWorkingTreeDiff](input)),
      onStatus: (input, listener, options) => {
        let current: VcsStatusResult | null = null;
        return transport.subscribe(
          (client) => client[WS_METHODS.subscribeVcsStatus](input),
          (event: VcsStatusStreamEvent) => {
            current = applyGitStatusStreamEvent(current, event);
            listener(current);
          },
          { ...options, tag: WS_METHODS.subscribeVcsStatus },
        );
      },
      listRefs: (input) => transport.request((client) => client[WS_METHODS.vcsListRefs](input)),
      createWorktree: (input) =>
        transport.request((client) => client[WS_METHODS.vcsCreateWorktree](input)),
      removeWorktree: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRemoveWorktree](input)),
      createRef: (input) => transport.request((client) => client[WS_METHODS.vcsCreateRef](input)),
      switchRef: (input) => transport.request((client) => client[WS_METHODS.vcsSwitchRef](input)),
      init: (input) => transport.request((client) => client[WS_METHODS.vcsInit](input)),
    },
    git: {
      resolvePullRequest: (input) =>
        transport.request((client) => client[WS_METHODS.gitResolvePullRequest](input)),
      preparePullRequestThread: (input) =>
        transport.request((client) => client[WS_METHODS.gitPreparePullRequestThread](input)),
    },
    server: {
      suggestNextPrompt: (input) =>
        transport.request((client) => client[WS_METHODS.serverSuggestNextPrompt](input)),
      codexExperimental: (input) =>
        transport.request((client) => client[WS_METHODS.codexExperimental](input)),
      codexThreadAttachments: (input) =>
        transport.request((client) => client[WS_METHODS.codexThreadAttachments](input)),
      getConfig: () => transport.request((client) => client[WS_METHODS.serverGetConfig]({})),
      interpretAtmosphereCommand: (input) =>
        transport.request((client) => client[WS_METHODS.serverInterpretAtmosphereCommand](input)),
      refreshProviders: (input) =>
        transport.request((client) => client[WS_METHODS.serverRefreshProviders](input ?? {})),
      consumeProviderRateLimitResetCredit: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverConsumeProviderRateLimitResetCredit](input),
        ),
      loginProvider: (input) =>
        transport.request((client) => client[WS_METHODS.serverLoginProvider](input)),
      checkProviderAccess: (input) =>
        transport.request((client) => client[WS_METHODS.serverCheckProviderAccess](input)),
      updateProvider: (input) =>
        transport.request((client) => client[WS_METHODS.serverUpdateProvider](input)),
      restartProviderRuntime: (input) =>
        transport.request((client) => client[WS_METHODS.serverRestartProviderRuntime](input)),
      openSystemPromptFile: () =>
        transport.request((client) => client[WS_METHODS.serverOpenSystemPromptFile]({})),
      upsertKeybinding: (input) =>
        transport.request((client) => client[WS_METHODS.serverUpsertKeybinding](input)),
      removeKeybinding: (input) =>
        transport.request((client) => client[WS_METHODS.serverRemoveKeybinding](input)),
      getSettings: () => transport.request((client) => client[WS_METHODS.serverGetSettings]({})),
      updateSettings: (patch) =>
        transport.request((client) => client[WS_METHODS.serverUpdateSettings]({ patch })),
      getClientSettings: () =>
        transport.request((client) => client[WS_METHODS.serverGetClientSettings]({})),
      updateClientSettings: (patch) =>
        transport.request((client) => client[WS_METHODS.serverUpdateClientSettings]({ patch })),
      getHardwareLightingStatus: () =>
        transport.request((client) => client[WS_METHODS.hardwareLightingGetStatus]({})),
      refreshHardwareLighting: () =>
        transport.request((client) => client[WS_METHODS.hardwareLightingRefresh]({})),
      applyHardwareLightingFrame: (input) =>
        transport.request((client) => client[WS_METHODS.hardwareLightingApplyFrame](input)),
      discoverSourceControl: () =>
        transport.request((client) => client[WS_METHODS.serverDiscoverSourceControl]({})),
      getTraceDiagnostics: () =>
        transport.request((client) =>
          client[WS_METHODS.serverGetTraceDiagnostics]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      getProcessDiagnostics: () =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProcessDiagnostics]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      getProjectSystemTelemetry: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProjectSystemTelemetry](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      getProcessResourceHistory: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProcessResourceHistory](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      getRuntimeLayerDiagnostics: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetRuntimeLayerDiagnostics](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      signalProcess: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSignalProcess](input).pipe(Effect.withTracerEnabled(false)),
        ),
      subscribeConfig: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeServerConfig]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeServerConfig,
        }),
      subscribeLifecycle: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeServerLifecycle]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeServerLifecycle,
        }),
      subscribeAuthAccess: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeAuthAccess]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeAuthAccess,
        }),
      getUsageStats: () => transport.request((client) => client[WS_METHODS.usageStatsGet]({})),
      subscribeUsageStats: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeUsageStats]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeUsageStats,
        }),
    },
    orchestration: {
      dispatchCommand: (input) =>
        // A WebSocket close can interrupt the response after the server has
        // committed this command. Retrying this exact object preserves its
        // commandId, allowing the durable server receipt to collapse the retry
        // instead of producing a duplicate message/steer.
        dispatchIdempotentCommandWithTransportRetry(() =>
          transport.request((client) => client[ORCHESTRATION_WS_METHODS.dispatchCommand](input)),
        ),
      getArchivedShellSnapshot: () =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]({}),
        ),
      getDeletedShellSnapshot: () =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot]({})),
      getThreadAgentConversations: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadAgentConversations](input),
        ),
      getThreadTurnActivityPage: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage](input),
        ),
      getThreadTurnWorkLogPresence: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence](input),
        ),
      hardDeleteThread: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.hardDeleteThread](input)),
      repairAssistantMessageFromProviderJournal: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal](input),
        ),
      repairThreadAssistantMessages: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages](input),
        ),
      subscribeShell: (listener, options) =>
        transport.subscribe(
          (client) => client[ORCHESTRATION_WS_METHODS.subscribeShell]({}),
          listener,
          { ...options, tag: ORCHESTRATION_WS_METHODS.subscribeShell },
        ),
      subscribeThread: (input, listener, options) =>
        transport.subscribe(
          (client) => client[ORCHESTRATION_WS_METHODS.subscribeThread](input),
          listener,
          { ...options, tag: ORCHESTRATION_WS_METHODS.subscribeThread },
        ),
    },
  };
}
