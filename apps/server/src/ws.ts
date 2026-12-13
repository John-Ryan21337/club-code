import { withCodexAttachmentOwner } from "./provider/CodexThreadAttachments.ts";
import { suggestNextPrompt } from "./textGeneration/PromptSuggestions.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "@cafecode/shared/InterruptSafeSemaphore";
import * as Stream from "effect/Stream";
import { type AuthAccessStreamEvent, AuthSessionId } from "@cafecode/contracts/auth";
import {
  CodexExperimentalError,
  CodexThreadAttachmentsError,
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  AgentBrowserRpcError,
  ClientSettingsError,
  CommandId,
  EventId,
  HardwareLightingRpcError,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  type OrchestrationEvent,
  type OrchestrationShellStreamEvent,
  OrchestrationGetSnapshotError,
  ORCHESTRATION_WS_METHODS,
  type ProviderInstanceId,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  OrchestrationReplayEventsError,
  FilesystemBrowseError,
  WorkspaceObservatoryError,
  ServerProjectSystemTelemetryError,
  ThreadId,
  ServerProviderRuntimeRestartError,
  WS_METHODS,
  WsRpcGroup,
} from "@cafecode/contracts";
import { clamp } from "effect/Number";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";
import { RpcSerialization, RpcServer } from "effect/unstable/rpc";

import { ServerConfig } from "./config.ts";
import { Keybindings } from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { normalizeDispatchCommand } from "./orchestration/Normalizer.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderJournalMessageRepairLive } from "./orchestration/Layers/ProviderJournalMessageRepair.ts";
import { ProviderJournalMessageRepair } from "./orchestration/Services/ProviderJournalMessageRepair.ts";
import { ThreadDetailSubscriptionRegistry } from "./orchestration/Services/ThreadDetailSubscriptionRegistry.ts";
import {
  isManualFollowUpDetailEvent,
  makeOrchestrationSubscriptionHub,
  type OrchestrationSubscriptionHubShape,
} from "./orchestration/Services/OrchestrationSubscriptionHub.ts";
import {
  observeRpcEffect,
  observeRpcStream,
  observeRpcStreamEffect,
} from "./observability/RpcInstrumentation.ts";
import { ProviderRegistry } from "./provider/Services/ProviderRegistry.ts";
import { ProviderService } from "./provider/Services/ProviderService.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderLoginLauncher from "./provider/providerLoginLauncher.ts";
import { checkProviderAccess } from "./provider/providerAccessPreflight.ts";
import { ServerLifecycleEvents } from "./serverLifecycleEvents.ts";
import { UsageStatsService } from "./usageStats/Services/UsageStatsService.ts";
import { ServerRuntimeStartup } from "./serverRuntimeStartup.ts";
import { redactServerSettingsForClient, ServerSettingsService } from "./serverSettings.ts";
import { ServerClientSettingsService } from "./serverClientSettings.ts";
import { WorkspaceEntries } from "./workspace/Services/WorkspaceEntries.ts";
import { WorkspaceFileSystem } from "./workspace/Services/WorkspaceFileSystem.ts";
import { WorkspacePathOutsideRootError } from "./workspace/Services/WorkspacePaths.ts";
import {
  WorkspaceObservatory,
  WorkspaceObservatoryFailure,
} from "./workspace/WorkspaceObservatory.ts";
import { VcsStatusBroadcaster } from "./vcs/VcsStatusBroadcaster.ts";
import { VcsProvisioningService } from "./vcs/VcsProvisioningService.ts";
import { GitWorkflowService } from "./git/GitWorkflowService.ts";
import { ProjectSetupScriptRunner } from "./project/Services/ProjectSetupScriptRunner.ts";
import { RepositoryIdentityResolver } from "./project/Services/RepositoryIdentityResolver.ts";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment.ts";
import { ServerAuth } from "./auth/Services/ServerAuth.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectSystemTelemetry from "./diagnostics/ProjectSystemTelemetry.ts";
import * as RuntimeLayerDiagnostics from "./diagnostics/RuntimeLayerDiagnostics.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as SourceControlDiscoveryLayer from "./sourceControl/SourceControlDiscovery.ts";
import { SourceControlRepositoryService } from "./sourceControl/SourceControlRepositoryService.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { hardDeleteThreadLocalData } from "./orchestration/threadHardDelete.ts";
import {
  BootstrapCredentialService,
  type BootstrapCredentialChange,
} from "./auth/Services/BootstrapCredentialService.ts";
import {
  SessionCredentialService,
  type SessionCredentialChange,
} from "./auth/Services/SessionCredentialService.ts";
import { respondToAuthError } from "./auth/http.ts";
import { deriveAuthClientMetadata } from "./auth/utils.ts";
import { ensureSystemPromptFile } from "./systemPromptFile.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import { makeWebSocketConnectionFlowControl } from "./websocket/ConnectionFlowControl.ts";
import { encodeThreadDetailSnapshotStreamItems } from "./websocket/ThreadDetailSnapshotStream.ts";
import { addProviderWebSocketDiagnostics } from "@cafecode/shared/providerPipelineDiagnostics";
import {
  HardwareLightingService,
  HardwareLightingServiceLive,
  type HardwareLightingServiceShape,
} from "./lighting/HardwareLightingService.ts";
import { canPublishHardwareLightingFrame } from "./lighting/HardwareLightingAuthority.ts";
const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isWorkspacePathOutsideRootError = Schema.is(WorkspacePathOutsideRootError);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
function isStreamingAssistantMessageEvent(event: OrchestrationEvent): boolean {
  return (
    event.type === "thread.message-sent" &&
    event.payload.role === "assistant" &&
    event.payload.streaming
  );
}

function doesActivityAffectShellStream(
  event: Extract<OrchestrationEvent, { readonly type: "thread.activity-appended" }>,
): boolean {
  switch (event.payload.activity.kind) {
    case "approval.requested":
    case "approval.resolved":
    case "provider.approval.respond.failed":
    case "user-input.requested":
    case "user-input.resolved":
    case "provider.user-input.respond.failed":
      return true;
    default:
      return false;
  }
}

const PROVIDER_STATUS_DEBOUNCE_MS = 200;
const CODEX_PROMPT_USAGE_REFRESH_THROTTLE_MS = 60_000;

function toAuthAccessStreamEvent(
  change: BootstrapCredentialChange | SessionCredentialChange,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: change.pairingLink,
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

const makeWsRpcLayer = (
  currentSessionId: AuthSessionId,
  orchestrationSubscriptionHub: OrchestrationSubscriptionHubShape,
  hardwareLighting: HardwareLightingServiceShape,
  canPublishHardwareLighting: boolean,
  agentBrowserAccessSemaphore: Semaphore.Semaphore,
) =>
  WsRpcGroup.toLayer(
    Effect.gen(function* () {
      const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
      const orchestrationEngine = yield* OrchestrationEngineService;
      const providerJournalMessageRepair = yield* ProviderJournalMessageRepair;
      const threadDetailSubscriptionRegistry = yield* ThreadDetailSubscriptionRegistry;
      const keybindings = yield* Keybindings;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const gitWorkflow = yield* GitWorkflowService;
      const vcsProvisioning = yield* VcsProvisioningService;
      const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
      const providerRegistry = yield* ProviderRegistry;
      const providerService = yield* ProviderService;
      const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
      const config = yield* ServerConfig;
      const workspaceObservatory = new WorkspaceObservatory(config.dbPath, config.cwd);
      const lifecycleEvents = yield* ServerLifecycleEvents;
      const serverSettings = yield* ServerSettingsService;
      const clientSettings = yield* ServerClientSettingsService;
      const usageStats = yield* UsageStatsService;
      const startup = yield* ServerRuntimeStartup;
      const workspaceEntries = yield* WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem;
      const projectSetupScriptRunner = yield* ProjectSetupScriptRunner;
      const repositoryIdentityResolver = yield* RepositoryIdentityResolver;
      const serverEnvironment = yield* ServerEnvironment;
      const serverAuth = yield* ServerAuth;
      const sourceControlDiscovery = yield* SourceControlDiscoveryLayer.SourceControlDiscovery;
      const automaticGitFetchInterval = serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.automaticGitFetchInterval),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read automatic Git fetch interval setting", {
            detail: cause.message,
          }).pipe(Effect.as(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
        ),
      );
      const codexPromptUsageRefreshAtRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(
        new Map(),
      );
      const sourceControlRepositories = yield* SourceControlRepositoryService;
      const bootstrapCredentials = yield* BootstrapCredentialService;
      const sessions = yield* SessionCredentialService;
      const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
      const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
      const projectSystemTelemetry = yield* ProjectSystemTelemetry.ProjectSystemTelemetry;
      const textGeneration = yield* TextGeneration.TextGeneration;
      const runtimeLayerDiagnostics = yield* RuntimeLayerDiagnostics.RuntimeLayerDiagnostics;
      addProviderWebSocketDiagnostics({ connectionOpenCount: 1 });
      const connectionFlowControl = makeWebSocketConnectionFlowControl();
      const serverCommandId = (tag: string) =>
        CommandId.make(`server:${tag}:${crypto.randomUUID()}`);

      const loadAuthAccessSnapshot = () =>
        Effect.all({
          pairingLinks: serverAuth.listPairingLinks().pipe(Effect.orDie),
          clientSessions: serverAuth.listClientSessions(currentSessionId).pipe(Effect.orDie),
        });

      const appendSetupScriptActivity = (input: {
        readonly threadId: ThreadId;
        readonly kind: "setup-script.requested" | "setup-script.started" | "setup-script.failed";
        readonly summary: string;
        readonly createdAt: string;
        readonly payload: Record<string, unknown>;
        readonly tone: "info" | "error";
      }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: serverCommandId("setup-script-activity"),
          threadId: input.threadId,
          activity: {
            id: EventId.make(crypto.randomUUID()),
            tone: input.tone,
            kind: input.kind,
            summary: input.summary,
            payload: input.payload,
            turnId: null,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        });

      const toDispatchCommandError = (cause: unknown, fallbackMessage: string) =>
        isOrchestrationDispatchCommandError(cause)
          ? cause
          : new OrchestrationDispatchCommandError({
              message: cause instanceof Error ? cause.message : fallbackMessage,
              cause,
            });

      const toBootstrapDispatchCommandCauseError = (cause: Cause.Cause<unknown>) => {
        const error = Cause.squash(cause);
        return isOrchestrationDispatchCommandError(error)
          ? error
          : new OrchestrationDispatchCommandError({
              message:
                error instanceof Error ? error.message : "Failed to bootstrap thread turn start.",
              cause,
            });
      };

      const enrichProjectEvent = (
        event: OrchestrationEvent,
      ): Effect.Effect<OrchestrationEvent, never, never> => {
        switch (event.type) {
          case "project.created":
            return repositoryIdentityResolver.resolve(event.payload.workspaceRoot).pipe(
              Effect.map((repositoryIdentity) => ({
                ...event,
                payload: {
                  ...event.payload,
                  repositoryIdentity,
                },
              })),
            );
          case "project.meta-updated":
            return Effect.gen(function* () {
              const workspaceRoot =
                event.payload.workspaceRoot ??
                Option.match(
                  yield* projectionSnapshotQuery.getProjectShellById(event.payload.projectId),
                  {
                    onNone: () => null,
                    onSome: (project) => project.workspaceRoot,
                  },
                ) ??
                null;
              if (workspaceRoot === null) {
                return event;
              }

              const repositoryIdentity = yield* repositoryIdentityResolver.resolve(workspaceRoot);
              return {
                ...event,
                payload: {
                  ...event.payload,
                  repositoryIdentity,
                },
              } satisfies OrchestrationEvent;
            }).pipe(Effect.catch(() => Effect.succeed(event)));
          default:
            return Effect.succeed(event);
        }
      };

      const enrichOrchestrationEvents = (events: ReadonlyArray<OrchestrationEvent>) =>
        Effect.forEach(events, enrichProjectEvent, { concurrency: 4 });

      const toShellStreamEvent = (
        event: OrchestrationEvent,
      ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> => {
        if (isStreamingAssistantMessageEvent(event)) {
          return Effect.succeed(Option.none());
        }
        if (event.type === "thread.activity-appended" && !doesActivityAffectShellStream(event)) {
          return Effect.succeed(Option.none());
        }

        switch (event.type) {
          case "project.created":
          case "project.meta-updated":
            return projectionSnapshotQuery.getProjectShellById(event.payload.projectId).pipe(
              Effect.map((project) =>
                Option.map(project, (nextProject) => ({
                  kind: "project-upserted" as const,
                  sequence: event.sequence,
                  project: nextProject,
                })),
              ),
              Effect.catch(() => Effect.succeed(Option.none())),
            );
          case "project.deleted":
            return Effect.succeed(
              Option.some({
                kind: "project-removed" as const,
                sequence: event.sequence,
                projectId: event.payload.projectId,
              }),
            );
          case "thread.deleted":
          case "thread.archived":
            return Effect.succeed(
              Option.some({
                kind: "thread-removed" as const,
                sequence: event.sequence,
                threadId: event.payload.threadId,
              }),
            );
          case "thread.unarchived":
            return projectionSnapshotQuery.getThreadShellById(event.payload.threadId).pipe(
              Effect.map((thread) =>
                Option.map(thread, (nextThread) => ({
                  kind: "thread-upserted" as const,
                  sequence: event.sequence,
                  thread: nextThread,
                })),
              ),
              Effect.catch(() => Effect.succeed(Option.none())),
            );
          default:
            if (event.aggregateKind !== "thread") {
              return Effect.succeed(Option.none());
            }
            return projectionSnapshotQuery
              .getThreadShellById(ThreadId.make(event.aggregateId))
              .pipe(
                Effect.map((thread) =>
                  Option.map(thread, (nextThread) => ({
                    kind: "thread-upserted" as const,
                    sequence: event.sequence,
                    thread: nextThread,
                  })),
                ),
                Effect.catch(() => Effect.succeed(Option.none())),
              );
        }
      };

      const dispatchBootstrapTurnStart = (
        command: Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
      ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> =>
        Effect.gen(function* () {
          const bootstrap = command.bootstrap;
          const { bootstrap: _bootstrap, ...finalTurnStartCommand } = command;
          let createdThread = false;
          let createdWorktree: { readonly cwd: string; readonly path: string } | null = null;
          let targetProjectId = bootstrap?.createThread?.projectId;
          let targetProjectCwd = bootstrap?.prepareWorktree?.projectCwd;
          let targetWorktreePath = bootstrap?.createThread?.worktreePath ?? null;

          const cleanupCreatedThread = () =>
            createdThread
              ? orchestrationEngine
                  .dispatch({
                    type: "thread.delete",
                    commandId: serverCommandId("bootstrap-thread-delete"),
                    threadId: command.threadId,
                  })
                  .pipe(Effect.ignoreCause({ log: true }))
              : Effect.void;

          const cleanupCreatedResources = () =>
            Effect.gen(function* () {
              if (createdWorktree) {
                const worktree = createdWorktree;
                yield* gitWorkflow
                  .removeWorktree({
                    cwd: worktree.cwd,
                    path: worktree.path,
                    force: false,
                  })
                  .pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("failed to remove unused bootstrap worktree", {
                        threadId: command.threadId,
                        worktreePath: worktree.path,
                        cause,
                      }),
                    ),
                  );
              }
              yield* cleanupCreatedThread();
            });

          const recordSetupScriptLaunchFailure = (input: {
            readonly error: unknown;
            readonly requestedAt: string;
            readonly worktreePath: string;
          }) => {
            const detail =
              input.error instanceof Error ? input.error.message : "Unknown setup failure.";
            return appendSetupScriptActivity({
              threadId: command.threadId,
              kind: "setup-script.failed",
              summary: "Setup script failed to start",
              createdAt: input.requestedAt,
              payload: {
                detail,
                worktreePath: input.worktreePath,
              },
              tone: "error",
            }).pipe(
              Effect.ignoreCause({ log: false }),
              Effect.flatMap(() =>
                Effect.logWarning("bootstrap turn start failed to launch setup script", {
                  threadId: command.threadId,
                  worktreePath: input.worktreePath,
                  detail,
                }),
              ),
            );
          };

          const runSetupProgram = () =>
            Effect.gen(function* () {
              if (!bootstrap?.runSetupScript || !targetWorktreePath) {
                return;
              }
              const worktreePath = targetWorktreePath;
              const requestedAt = yield* nowIso;
              yield* projectSetupScriptRunner
                .runForThread({
                  threadId: command.threadId,
                  ...(targetProjectId ? { projectId: targetProjectId } : {}),
                  ...(targetProjectCwd ? { projectCwd: targetProjectCwd } : {}),
                  worktreePath,
                })
                .pipe(
                  Effect.matchEffect({
                    onFailure: (error) =>
                      recordSetupScriptLaunchFailure({
                        error,
                        requestedAt,
                        worktreePath,
                      }),
                    onSuccess: () => Effect.void,
                  }),
                );
            });

          const bootstrapProgram = Effect.gen(function* () {
            if (bootstrap?.createThread) {
              yield* orchestrationEngine.dispatch({
                type: "thread.create",
                commandId: serverCommandId("bootstrap-thread-create"),
                threadId: command.threadId,
                projectId: bootstrap.createThread.projectId,
                title: bootstrap.createThread.title,
                modelSelection: bootstrap.createThread.modelSelection,
                runtimeMode: bootstrap.createThread.runtimeMode,
                interactionMode: bootstrap.createThread.interactionMode,
                branch: bootstrap.createThread.branch,
                worktreePath: bootstrap.createThread.worktreePath,
                createdAt: bootstrap.createThread.createdAt,
              });
              createdThread = true;
            }

            if (bootstrap?.prepareWorktree) {
              const worktree = yield* gitWorkflow.createWorktree({
                cwd: bootstrap.prepareWorktree.projectCwd,
                refName: bootstrap.prepareWorktree.baseBranch,
                newRefName: bootstrap.prepareWorktree.branch,
                path: null,
              });
              targetWorktreePath = worktree.worktree.path;
              createdWorktree = {
                cwd: bootstrap.prepareWorktree.projectCwd,
                path: worktree.worktree.path,
              };
              yield* orchestrationEngine.dispatch({
                type: "thread.meta.update",
                commandId: serverCommandId("bootstrap-thread-meta-update"),
                threadId: command.threadId,
                branch: worktree.worktree.refName,
                worktreePath: targetWorktreePath,
              });
              yield* refreshGitStatus(targetWorktreePath);
            }

            yield* runSetupProgram();

            return yield* orchestrationEngine.dispatch(finalTurnStartCommand);
          });

          return yield* bootstrapProgram.pipe(
            Effect.catchCause((cause) => {
              const dispatchError = toBootstrapDispatchCommandCauseError(cause);
              if (Cause.hasInterruptsOnly(cause)) {
                // The queued command can still be accepted after its caller is interrupted.
                return Effect.fail(dispatchError);
              }
              return cleanupCreatedResources().pipe(
                Effect.flatMap(() => Effect.fail(dispatchError)),
              );
            }),
          );
        });

      const resolvePromptProviderInstanceId = (
        command: Extract<
          OrchestrationCommand,
          {
            readonly type: "thread.auto-nudge.dispatch" | "thread.turn.start" | "thread.turn.steer";
          }
        >,
      ): Effect.Effect<ProviderInstanceId | undefined> => {
        if (command.type === "thread.turn.start") {
          const explicitInstanceId =
            command.modelSelection?.instanceId ??
            command.bootstrap?.createThread?.modelSelection.instanceId;
          if (explicitInstanceId !== undefined) {
            return Effect.succeed(explicitInstanceId);
          }
        }

        return projectionSnapshotQuery.getThreadShellById(command.threadId).pipe(
          Effect.map((thread) =>
            Option.match(thread, {
              onNone: () => undefined,
              onSome: (value) =>
                value.session?.providerInstanceId ?? value.modelSelection.instanceId,
            }),
          ),
          Effect.catch(() => Effect.sync((): ProviderInstanceId | undefined => undefined)),
        );
      };

      const refreshCodexUsageAfterPrompt = (command: OrchestrationCommand): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (
            command.type !== "thread.auto-nudge.dispatch" &&
            command.type !== "thread.turn.start" &&
            command.type !== "thread.turn.steer"
          ) {
            return;
          }

          const instanceId = yield* resolvePromptProviderInstanceId(command);
          if (instanceId === undefined) {
            return;
          }

          const providers = yield* providerRegistry.getProviders;
          const provider = providers.find((candidate) => candidate.instanceId === instanceId);
          if (provider?.driver !== "codex") {
            return;
          }

          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const shouldRefresh = yield* Ref.modify(codexPromptUsageRefreshAtRef, (previous) => {
            const previousRefreshAt = previous.get(instanceId);
            if (
              previousRefreshAt !== undefined &&
              nowMs - previousRefreshAt < CODEX_PROMPT_USAGE_REFRESH_THROTTLE_MS
            ) {
              return [false, previous] as const;
            }
            const next = new Map(previous);
            next.set(instanceId, nowMs);
            return [true, next] as const;
          });
          if (!shouldRefresh) {
            return;
          }

          // Provider account usage is display metadata, never part of the
          // prompt-send critical path. Refresh it in the background and let the
          // normal provider snapshot stream update the renderer when it lands.
          yield* providerRegistry.refreshInstanceAccountUsage(instanceId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("codex prompt usage refresh failed", {
                commandType: command.type,
                instanceId,
                cause: Cause.pretty(cause),
              }),
            ),
            Effect.asVoid,
          );
        });

      const dispatchNormalizedCommand = (
        normalizedCommand: OrchestrationCommand,
      ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> => {
        const dispatchEffect =
          normalizedCommand.type === "thread.turn.start" && normalizedCommand.bootstrap
            ? dispatchBootstrapTurnStart(normalizedCommand)
            : orchestrationEngine
                .dispatch(normalizedCommand)
                .pipe(
                  Effect.mapError((cause) =>
                    toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
                  ),
                );

        return startup.enqueueCommand(dispatchEffect).pipe(
          Effect.tap(() =>
            refreshCodexUsageAfterPrompt(normalizedCommand).pipe(
              Effect.ignoreCause({ log: true }),
              Effect.forkDetach,
            ),
          ),
          Effect.mapError((cause) =>
            toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
          ),
        );
      };

      const loadServerConfig = Effect.gen(function* () {
        const keybindingsConfig = yield* keybindings.loadConfigState;
        const providers = yield* providerRegistry.getProviders;
        const settings = redactServerSettingsForClient(yield* serverSettings.getSettings);
        const syncedClientSettings = yield* clientSettings.getSettings;
        const environment = yield* serverEnvironment.getDescriptor;
        const auth = yield* serverAuth.getDescriptor();

        return {
          environment,
          auth,
          cwd: config.cwd,
          keybindingsConfigPath: config.keybindingsConfigPath,
          systemPromptPath: config.systemPromptPath,
          keybindings: keybindingsConfig.keybindings,
          issues: keybindingsConfig.issues,
          providers,
          availableEditors: ExternalLauncher.resolveAvailableEditors(),
          terminal: ExternalLauncher.resolveTerminalAvailability(),
          observability: {
            logsDirectoryPath: config.logsDir,
            localTracingEnabled: true,
            ...(config.otlpTracesUrl !== undefined ? { otlpTracesUrl: config.otlpTracesUrl } : {}),
            otlpTracesEnabled: config.otlpTracesUrl !== undefined,
            ...(config.otlpMetricsUrl !== undefined
              ? { otlpMetricsUrl: config.otlpMetricsUrl }
              : {}),
            otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
          },
          settings,
          clientSettings: syncedClientSettings,
          ambientExperienceCapabilities: config.ambientExperienceCapabilities,
        };
      });

      const refreshGitStatus = (cwd: string) =>
        vcsStatusBroadcaster
          .refreshStatus(cwd)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

      return WsRpcGroup.of({
        [WS_METHODS.codexExperimental]: (input) =>
          Effect.gen(function* () {
            if (!providerService.codexExperimental)
              return yield* Effect.fail(
                new CodexExperimentalError({
                  detail: "Codex experimental controls are unavailable.",
                }),
              );
            return yield* withCodexAttachmentOwner({
              sessionId: currentSessionId,
              listSessions: sessions.listActive(),
              operation: providerService.codexExperimental(input),
              onInvalidated:
                input.action.kind === "voiceStart" || input.action.kind === "voiceRenew"
                  ? providerService
                      .codexExperimental({
                        ...input,
                        action: { kind: "voiceStop", sessionKey: input.action.sessionKey },
                      })
                      .pipe(Effect.timeout("5 seconds"), Effect.ignore, Effect.asVoid)
                  : Effect.void,
            });
          }).pipe(
            Effect.timeout("25 seconds"),
            Effect.mapError(
              () =>
                new CodexExperimentalError({
                  detail:
                    "The experimental Codex operation failed. Check the owner session and provider settings.",
                }),
            ),
          ),
        [WS_METHODS.codexThreadAttachments]: (input) =>
          Effect.gen(function* () {
            if (!providerService.codexThreadAttachments) {
              return yield* Effect.fail(
                new CodexThreadAttachmentsError({ detail: "Thread attachments are unavailable." }),
              );
            }
            return yield* withCodexAttachmentOwner({
              sessionId: currentSessionId,
              listSessions: sessions.listActive(),
              operation: providerService.codexThreadAttachments(input),
            });
          }).pipe(
            Effect.timeout("15 seconds"),
            Effect.mapError(
              () =>
                new CodexThreadAttachmentsError({
                  detail:
                    "Could not read or change Codex attachments. Check the session and attachment limits.",
                }),
            ),
          ),
        [WS_METHODS.serverInterpretAtmosphereCommand]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverInterpretAtmosphereCommand,
            textGeneration.generateAtmosphereCommands({
              cwd: config.cwd,
              request: input.request,
              modelSelection: input.modelSelection,
            }),
            { "rpc.aggregate": "atmosphere" },
          ),
        [WS_METHODS.serverSuggestNextPrompt]: (input) =>
          suggestNextPrompt({
            ...input,
            cwd: config.cwd,
            textGeneration,
            enabled: clientSettings.getSettings.pipe(
              Effect.map((settings) => settings.promptSuggestionsEnabled),
            ),
            readShell: () => projectionSnapshotQuery.getThreadShellById(input.threadId),
            readThread: () => projectionSnapshotQuery.getThreadDetailById(input.threadId),
          }),
        [WS_METHODS.agentBrowserGrant]: (input) =>
          observeRpcEffect(
            WS_METHODS.agentBrowserGrant,
            Effect.gen(function* () {
              const settings = yield* clientSettings.getSettings;
              if (settings.agentBrowserDisabledThreadIds.includes(input.threadId)) {
                return yield* Effect.fail(
                  new Error("Agent Browser access is disabled for this thread."),
                );
              }
              const sessions = yield* providerService.listSessions();
              const exactSession = sessions.some(
                (session) =>
                  session.threadId === input.threadId &&
                  session.providerInstanceId === input.providerInstanceId &&
                  (session.provider === "codex" || session.provider === "claudeAgent") &&
                  session.status !== "closed" &&
                  session.status !== "error",
              );
              if (!exactSession) {
                return yield* Effect.fail(
                  new Error(
                    "Browser control requires a live Codex or Claude session for this thread and provider instance.",
                  ),
                );
              }
              return yield* (
                providerService.grantAgentBrowser?.(input) ??
                  Effect.die(new Error("Agent browser bridge is unavailable."))
              );
            }),
            { "rpc.aggregate": "agentBrowser" },
          ).pipe(
            Effect.mapError(
              (error) =>
                new AgentBrowserRpcError({
                  reason: error instanceof Error ? error.message : String(error),
                }),
            ),
          ),
        [WS_METHODS.agentBrowserRevoke]: (input) =>
          observeRpcEffect(
            WS_METHODS.agentBrowserRevoke,
            providerService.revokeAgentBrowser?.(input) ??
              Effect.die(new Error("Agent browser bridge is unavailable.")),
            { "rpc.aggregate": "agentBrowser" },
          ).pipe(
            Effect.mapError(
              (error) =>
                new AgentBrowserRpcError({
                  reason: error instanceof Error ? error.message : String(error),
                }),
            ),
          ),
        [WS_METHODS.agentBrowserPoll]: (input) =>
          observeRpcEffect(
            WS_METHODS.agentBrowserPoll,
            clientSettings.getSettings.pipe(
              Effect.flatMap(
                (settings) =>
                  providerService.pollAgentBrowser?.({
                    ...input,
                    disabledThreadIds: settings.agentBrowserDisabledThreadIds,
                  }) ?? Effect.die(new Error("Agent browser bridge is unavailable.")),
              ),
              agentBrowserAccessSemaphore.withPermits(1),
            ),
            { "rpc.aggregate": "agentBrowser" },
          ).pipe(
            Effect.mapError(
              (error) =>
                new AgentBrowserRpcError({
                  reason: error instanceof Error ? error.message : String(error),
                }),
            ),
          ),
        [WS_METHODS.agentBrowserComplete]: (input) =>
          observeRpcEffect(
            WS_METHODS.agentBrowserComplete,
            providerService.completeAgentBrowser?.(input) ??
              Effect.die(new Error("Agent browser bridge is unavailable.")),
            { "rpc.aggregate": "agentBrowser" },
          ).pipe(
            Effect.mapError(
              (error) =>
                new AgentBrowserRpcError({
                  reason: error instanceof Error ? error.message : String(error),
                }),
            ),
          ),
        [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.dispatchCommand,
            Effect.gen(function* () {
              const normalizedCommand = yield* normalizeDispatchCommand(command);
              const result = yield* dispatchNormalizedCommand(normalizedCommand);
              if (normalizedCommand.type === "thread.archive") {
                // Always serialize an idempotent provider stop behind archive.
                // A pre-dispatch shell check races with Auto Nudge: a turn may
                // start after the check but before archive commits. Once
                // archive revokes dispatch authority, this unconditional stop
                // catches any provider work that won the queue immediately
                // before it.
                yield* Effect.gen(function* () {
                  const stopCommand = yield* normalizeDispatchCommand({
                    type: "thread.session.stop",
                    commandId: CommandId.make(
                      `session-stop-for-archive:${normalizedCommand.commandId}`,
                    ),
                    threadId: normalizedCommand.threadId,
                    createdAt: yield* nowIso,
                  });

                  yield* dispatchNormalizedCommand(stopCommand);
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("failed to stop provider session during archive", {
                      threadId: normalizedCommand.threadId,
                      cause,
                    }),
                  ),
                );
              }
              return result;
            }).pipe(
              Effect.mapError((cause) =>
                isOrchestrationDispatchCommandError(cause)
                  ? cause
                  : new OrchestrationDispatchCommandError({
                      message: "Failed to dispatch orchestration command",
                      cause,
                    }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.replayEvents]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.replayEvents,
            Stream.runCollect(
              orchestrationEngine.readEvents(
                clamp(input.fromSequenceExclusive, {
                  maximum: Number.MAX_SAFE_INTEGER,
                  minimum: 0,
                }),
              ),
            ).pipe(
              Effect.map((events) =>
                Array.from(events).filter(
                  // Saved Auto Nudge and manual follow-up state belongs to
                  // exact-thread detail. Global replay has no thread scope, so
                  // reconnecting shell clients recover it from detail streams
                  // and receive only the prompt-free manual queue count here.
                  (event) =>
                    event.type !== "thread.auto-nudge-configured" &&
                    !isManualFollowUpDetailEvent(event),
                ),
              ),
              Effect.flatMap(enrichOrchestrationEvents),
              Effect.mapError(
                (cause) =>
                  new OrchestrationReplayEventsError({
                    message: "Failed to replay orchestration events",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.subscribeShell]: (_input) =>
          observeRpcStreamEffect(
            ORCHESTRATION_WS_METHODS.subscribeShell,
            Effect.gen(function* () {
              const snapshot = yield* projectionSnapshotQuery.getShellSnapshot().pipe(
                Effect.tapError((cause) =>
                  Effect.logError("orchestration shell snapshot load failed", { cause }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationGetSnapshotError({
                      message: "Failed to load orchestration shell snapshot",
                      cause,
                    }),
                ),
              );

              const liveStream = orchestrationSubscriptionHub
                .eventsFrom({
                  fromSequenceExclusive: snapshot.snapshotSequence,
                  route: { kind: "shell" },
                })
                .pipe(
                  Stream.mapEffect(toShellStreamEvent),
                  Stream.flatMap((event) =>
                    Option.isSome(event) ? Stream.succeed(event.value) : Stream.empty,
                  ),
                );

              return connectionFlowControl.wrapBulkStream(
                Stream.concat(
                  Stream.make({
                    kind: "snapshot" as const,
                    snapshot,
                  }),
                  liveStream,
                ),
              );
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: (_input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
            projectionSnapshotQuery.getArchivedShellSnapshot().pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration archived shell snapshot load failed", { cause }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to load archived orchestration shell snapshot",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot]: (_input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot,
            projectionSnapshotQuery.getDeletedShellSnapshot().pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration deleted shell snapshot load failed", { cause }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to load deleted orchestration shell snapshot",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.hardDeleteThread]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.hardDeleteThread,
            hardDeleteThreadLocalData(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to permanently delete thread",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal,
            providerJournalMessageRepair.repairAssistantMessage(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to repair assistant message from provider journal",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages,
            providerJournalMessageRepair.repairThreadAssistantMessages(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to repair thread assistant messages",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getThreadAgentConversations]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getThreadAgentConversations,
            projectionSnapshotQuery.getThreadAgentConversations(input).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationGetSnapshotError({
                    message: "Could not load agent conversations.",
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage,
            projectionSnapshotQuery.getThreadTurnActivityPage(input).pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration turn activity page load failed", {
                  threadId: input.threadId,
                  turnId: input.turnId,
                  offset: input.offset,
                  limit: input.limit,
                  cause,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: `Failed to load work log activity for turn ${input.turnId}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence,
            projectionSnapshotQuery.getThreadTurnWorkLogPresence(input).pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration turn work-log presence load failed", {
                  threadId: input.threadId,
                  turnCount: input.turnIds.length,
                  cause,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: `Failed to discover historical work logs for thread ${input.threadId}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.subscribeThread]: (input) =>
          observeRpcStreamEffect(
            ORCHESTRATION_WS_METHODS.subscribeThread,
            Effect.gen(function* () {
              const threadDetailSnapshot = yield* projectionSnapshotQuery
                .getThreadDetailSnapshotById(input.threadId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationGetSnapshotError({
                        message: `Failed to load thread ${input.threadId}`,
                        cause,
                      }),
                  ),
                );

              if (Option.isNone(threadDetailSnapshot)) {
                return yield* new OrchestrationGetSnapshotError({
                  message: `Thread ${input.threadId} was not found`,
                  cause: input.threadId,
                });
              }

              yield* threadDetailSubscriptionRegistry.retain(input.threadId);
              yield* Effect.addFinalizer(() =>
                threadDetailSubscriptionRegistry.release(input.threadId),
              );

              const snapshotItems = yield* Effect.try({
                try: () => encodeThreadDetailSnapshotStreamItems(threadDetailSnapshot.value),
                catch: (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: `Failed to encode thread ${input.threadId} snapshot`,
                    cause,
                  }),
              });

              const liveStream = orchestrationSubscriptionHub
                .eventsFrom({
                  fromSequenceExclusive: threadDetailSnapshot.value.snapshotSequence,
                  route: { kind: "thread", threadId: input.threadId },
                })
                .pipe(
                  Stream.map((event) => ({
                    kind: "event" as const,
                    event,
                  })),
                );

              return connectionFlowControl.wrapBulkStream(
                Stream.concat(Stream.fromIterable(snapshotItems), liveStream),
              );
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [WS_METHODS.serverGetConfig]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetConfig, loadServerConfig, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverRefreshProviders]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRefreshProviders,
            (input.instanceId !== undefined
              ? input.usageOnly === true
                ? clientSettings.getSettings.pipe(
                    Effect.flatMap((settings) =>
                      settings.providerUsageWidgetEnabled
                        ? providerRegistry.refreshInstanceAccountUsage(
                            input.instanceId as ProviderInstanceId,
                            { force: input.force === true },
                          )
                        : providerRegistry.getProviders,
                    ),
                    // Consent lookup is a fail-closed authorization boundary
                    // for the experimental provider poll.
                    Effect.catch(() => providerRegistry.getProviders),
                  )
                : providerRegistry.refreshInstance(input.instanceId)
              : providerRegistry.refresh()
            ).pipe(Effect.map((providers) => ({ providers }))),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverCheckProviderAccess]: (input) =>
          observeRpcEffect(WS_METHODS.serverCheckProviderAccess, checkProviderAccess(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverConsumeProviderRateLimitResetCredit]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverConsumeProviderRateLimitResetCredit,
            // Operator-initiated and irreversible: unlike the usage poll this is
            // never gated on the widget consent flag, and it is never retried
            // here — `attemptId` is what makes a client retry safe.
            providerRegistry.consumeInstanceRateLimitResetCredit({
              instanceId: input.instanceId,
              attemptId: input.attemptId,
              ...(input.creditId !== undefined ? { creditId: input.creditId } : {}),
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverUpdateProvider]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateProvider,
            providerMaintenanceRunner.updateProvider(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverLoginProvider]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverLoginProvider,
            ProviderLoginLauncher.loginProvider(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverRestartProviderRuntime]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRestartProviderRuntime,
            providerService.restartProviderRuntime(input).pipe(
              Effect.flatMap((result) =>
                providerRegistry.refreshInstance(input.instanceId).pipe(
                  Effect.map((providers) => ({
                    ...result,
                    providers,
                  })),
                ),
              ),
              Effect.mapError(
                (error) =>
                  new ServerProviderRuntimeRestartError({
                    instanceId: input.instanceId,
                    reason:
                      error instanceof Error ? error.message : "Provider runtime restart failed.",
                    cause: error,
                  }),
              ),
            ),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverOpenSystemPromptFile]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverOpenSystemPromptFile,
            ensureSystemPromptFile(config.systemPromptPath).pipe(
              Effect.as({ path: config.systemPromptPath }),
            ),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverUpsertKeybinding]: (rule) =>
          observeRpcEffect(
            WS_METHODS.serverUpsertKeybinding,
            Effect.gen(function* () {
              const keybindingsConfig = yield* keybindings.upsertKeybindingRule(rule);
              return { keybindings: keybindingsConfig, issues: [] };
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverRemoveKeybinding]: (rule) =>
          observeRpcEffect(
            WS_METHODS.serverRemoveKeybinding,
            Effect.gen(function* () {
              const keybindingsConfig = yield* keybindings.removeKeybindingRule(rule);
              return { keybindings: keybindingsConfig, issues: [] };
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverGetSettings]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetSettings,
            serverSettings.getSettings.pipe(Effect.map(redactServerSettingsForClient)),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverUpdateSettings]: ({ patch }) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateSettings,
            serverSettings.updateSettings(patch).pipe(Effect.map(redactServerSettingsForClient)),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetClientSettings]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetClientSettings, clientSettings.getSettings, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverUpdateClientSettings]: ({ patch }) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateClientSettings,
            clientSettings.updateSettings(patch).pipe(
              Effect.tap((settings) =>
                patch.agentBrowserDisabledThreadIds === undefined
                  ? Effect.void
                  : Effect.forEach(
                      settings.agentBrowserDisabledThreadIds,
                      (threadId) =>
                        providerService.revokeAgentBrowser?.({ reason: "operator", threadId }).pipe(
                          Effect.asVoid,
                          Effect.mapError(
                            () =>
                              new ClientSettingsError({
                                settingsPath: config.clientSettingsPath,
                                detail: "Could not apply the Agent Browser thread access setting.",
                              }),
                          ),
                        ) ?? Effect.void,
                      { discard: true },
                    ),
              ),
              // Share this lock across connections: an older poll must finish
              // before a persisted deny is applied to the provider daemon.
              agentBrowserAccessSemaphore.withPermits(1),
              Effect.tap((settings) => hardwareLighting.reconcile(settings)),
            ),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.hardwareLightingGetStatus]: (_input) =>
          observeRpcEffect(
            WS_METHODS.hardwareLightingGetStatus,
            clientSettings.getSettings.pipe(Effect.flatMap(hardwareLighting.getStatus)),
            { "rpc.aggregate": "hardware-lighting" },
          ),
        [WS_METHODS.hardwareLightingRefresh]: (_input) =>
          observeRpcEffect(
            WS_METHODS.hardwareLightingRefresh,
            clientSettings.getSettings.pipe(Effect.flatMap(hardwareLighting.refresh)),
            { "rpc.aggregate": "hardware-lighting" },
          ),
        [WS_METHODS.hardwareLightingApplyFrame]: (input) =>
          observeRpcEffect(
            WS_METHODS.hardwareLightingApplyFrame,
            Effect.gen(function* () {
              if (!canPublishHardwareLighting) {
                return yield* Effect.fail(
                  new HardwareLightingRpcError({
                    detail:
                      "Physical lighting frames are accepted only from the local Club Code desktop client.",
                  }),
                );
              }
              const settings = yield* clientSettings.getSettings;
              return yield* hardwareLighting.applyFrame(settings, input);
            }),
            { "rpc.aggregate": "hardware-lighting" },
          ),
        [WS_METHODS.usageStatsGet]: (_input) =>
          observeRpcEffect(WS_METHODS.usageStatsGet, usageStats.get, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.subscribeUsageStats]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeUsageStats,
            // Snapshot is a cheap in-memory read; push at ~10 Hz so the client
            // reflects live in-memory totals in real time (the DB flush cadence
            // is irrelevant here — reads never touch SQL after startup).
            Effect.succeed(
              Stream.fromEffect(usageStats.snapshot).pipe(
                Stream.repeat(Schedule.spaced(Duration.millis(100))),
              ),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverDiscoverSourceControl]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverDiscoverSourceControl,
            sourceControlDiscovery.discover,
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetTraceDiagnostics,
            TraceDiagnostics.readTraceDiagnostics({
              traceFilePath: config.serverTracePath,
              maxFiles: config.traceMaxFiles,
            }),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetProcessDiagnostics]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetProcessDiagnostics, processDiagnostics.read, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverGetProjectSystemTelemetry]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverGetProjectSystemTelemetry,
            projectionSnapshotQuery.getProjectWorkspaceRootById(input.projectId).pipe(
              Effect.mapError(
                () =>
                  new ServerProjectSystemTelemetryError({
                    kind: "project-lookup-failed",
                    message: "Failed to resolve the selected project.",
                  }),
              ),
              Effect.flatMap((project) =>
                Option.match(project, {
                  onNone: () =>
                    Effect.fail(
                      new ServerProjectSystemTelemetryError({
                        kind: "project-not-found",
                        message: "The selected project is no longer available.",
                      }),
                    ),
                  onSome: (workspaceRoot) =>
                    projectSystemTelemetry.read({
                      projectId: input.projectId,
                      workspaceRoot,
                    }),
                }),
              ),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverGetProcessResourceHistory,
            processResourceMonitor.readHistory(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetRuntimeLayerDiagnostics]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverGetRuntimeLayerDiagnostics,
            runtimeLayerDiagnostics.read(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverSignalProcess]: (input) =>
          observeRpcEffect(WS_METHODS.serverSignalProcess, processDiagnostics.signal(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.sourceControlLookupRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlLookupRepository,
            sourceControlRepositories.lookupRepository(input),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.sourceControlCloneRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlCloneRepository,
            sourceControlRepositories.cloneRepository(input),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.projectsSearchEntries]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsSearchEntries,
            workspaceEntries.search(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectSearchEntriesError({
                    message: `Failed to search workspace entries: ${cause.detail}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.projectsWriteFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsWriteFile,
            workspaceFileSystem.writeFile(input).pipe(
              Effect.mapError((cause) => {
                const message = isWorkspacePathOutsideRootError(cause)
                  ? "Workspace file path must stay within the project root."
                  : "Failed to write workspace file";
                return new ProjectWriteFileError({
                  message,
                  cause,
                });
              }),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.shellOpenInEditor]: (input) =>
          observeRpcEffect(WS_METHODS.shellOpenInEditor, externalLauncher.launchEditor(input), {
            "rpc.aggregate": "workspace",
          }),
        [WS_METHODS.shellOpenTerminal]: (input) =>
          observeRpcEffect(WS_METHODS.shellOpenTerminal, externalLauncher.launchTerminal(input), {
            "rpc.aggregate": "workspace",
          }),
        [WS_METHODS.filesystemBrowse]: (input) =>
          observeRpcEffect(
            WS_METHODS.filesystemBrowse,
            workspaceEntries.browse(input).pipe(
              Effect.mapError(
                (cause) =>
                  new FilesystemBrowseError({
                    message: cause.detail,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceObservatoryTree]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceObservatoryTree,
            Effect.tryPromise({
              try: () => workspaceObservatory.tree(input),
              catch: (cause) =>
                new WorkspaceObservatoryError({
                  message:
                    cause instanceof WorkspaceObservatoryFailure
                      ? cause.message
                      : "Unable to inspect this workspace.",
                }),
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceObservatoryReadFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceObservatoryReadFile,
            Effect.tryPromise({
              try: () => workspaceObservatory.readFile(input),
              catch: (cause) =>
                new WorkspaceObservatoryError({
                  message:
                    cause instanceof WorkspaceObservatoryFailure
                      ? cause.message
                      : "Unable to read this file.",
                }),
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceObservatoryDatabases]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceObservatoryDatabases,
            Effect.tryPromise({
              try: () => workspaceObservatory.databases(input),
              catch: (cause) =>
                new WorkspaceObservatoryError({
                  message:
                    cause instanceof WorkspaceObservatoryFailure
                      ? cause.message
                      : "Unable to list databases.",
                }),
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceObservatoryTables]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceObservatoryTables,
            Effect.tryPromise({
              try: () => workspaceObservatory.tables(input),
              catch: (cause) =>
                new WorkspaceObservatoryError({
                  message:
                    cause instanceof WorkspaceObservatoryFailure
                      ? cause.message
                      : "Unable to list database tables.",
                }),
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceObservatoryRows]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceObservatoryRows,
            Effect.tryPromise({
              try: () => workspaceObservatory.rows(input),
              catch: (cause) =>
                new WorkspaceObservatoryError({
                  message:
                    cause instanceof WorkspaceObservatoryFailure
                      ? cause.message
                      : "Unable to read database rows.",
                }),
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceObservatoryActivity]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceObservatoryActivity,
            Effect.tryPromise({
              try: () => workspaceObservatory.activity(input),
              catch: (cause) =>
                new WorkspaceObservatoryError({
                  message:
                    cause instanceof WorkspaceObservatoryFailure
                      ? cause.message
                      : "Unable to read observed activity.",
                }),
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.subscribeVcsStatus]: (input) =>
          observeRpcStream(
            WS_METHODS.subscribeVcsStatus,
            vcsStatusBroadcaster.streamStatus(input, {
              automaticRemoteRefreshInterval: automaticGitFetchInterval,
            }),
            {
              "rpc.aggregate": "vcs",
            },
          ),
        [WS_METHODS.vcsRefreshStatus]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRefreshStatus,
            vcsStatusBroadcaster.refreshStatus(input.cwd),
            {
              "rpc.aggregate": "vcs",
            },
          ),
        [WS_METHODS.vcsWorkingTreeDiff]: (input) =>
          observeRpcEffect(WS_METHODS.vcsWorkingTreeDiff, gitWorkflow.workingTreeDiff(input), {
            "rpc.aggregate": "vcs",
          }),
        [WS_METHODS.vcsPull]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsPull,
            gitWorkflow.pullCurrentBranch(input.cwd).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) => Effect.failCause(cause),
                onSuccess: (result) =>
                  refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true }), Effect.as(result)),
              }),
            ),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.gitResolvePullRequest]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitResolvePullRequest,
            gitWorkflow.resolvePullRequest(input),
            {
              "rpc.aggregate": "git",
            },
          ),
        [WS_METHODS.gitPreparePullRequestThread]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitPreparePullRequestThread,
            gitWorkflow
              .preparePullRequestThread(input)
              .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.vcsListRefs]: (input) =>
          observeRpcEffect(WS_METHODS.vcsListRefs, gitWorkflow.listRefs(input), {
            "rpc.aggregate": "vcs",
          }),
        [WS_METHODS.vcsCreateWorktree]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsCreateWorktree,
            gitWorkflow.createWorktree(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsRemoveWorktree]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRemoveWorktree,
            gitWorkflow.removeWorktree(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsCreateRef]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsCreateRef,
            gitWorkflow.createRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsSwitchRef]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsSwitchRef,
            gitWorkflow.switchRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsInit]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsInit,
            vcsProvisioning
              .initRepository(input)
              .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.subscribeServerConfig]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeServerConfig,
            Effect.gen(function* () {
              const keybindingsUpdates = keybindings.streamChanges.pipe(
                Stream.map((event) => ({
                  version: 1 as const,
                  type: "keybindingsUpdated" as const,
                  payload: {
                    keybindings: event.keybindings,
                    issues: event.issues,
                  },
                })),
              );
              const providerStatuses = providerRegistry.streamChanges.pipe(
                Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
                // A refresh can finish writing its cache after another refresh
                // has advanced the registry. Sample the current snapshot when
                // publishing the coalesced change.
                Stream.mapEffect(() => providerRegistry.getProviders),
                Stream.map((providers) => ({
                  version: 1 as const,
                  type: "providerStatuses" as const,
                  payload: { providers },
                })),
              );
              const settingsUpdates = serverSettings.streamChanges.pipe(
                Stream.map((settings) => redactServerSettingsForClient(settings)),
                Stream.map((settings) => ({
                  version: 1 as const,
                  type: "settingsUpdated" as const,
                  payload: { settings },
                })),
              );
              const clientSettingsUpdates = clientSettings.streamChanges.pipe(
                Stream.map((settings) => ({
                  version: 1 as const,
                  type: "clientSettingsUpdated" as const,
                  payload: { clientSettings: settings },
                })),
              );

              // A renderer subscription is a read boundary, not a provider
              // maintenance command. Managed snapshots already perform an
              // initial probe and periodic refresh; forcing every provider
              // here made reconnect storms repeatedly execute CLI version and
              // login checks. The initial event below reads the latest cached
              // snapshots, then `providerStatuses` carries future changes.
              const liveUpdates = Stream.merge(
                keybindingsUpdates,
                Stream.merge(
                  providerStatuses,
                  Stream.merge(settingsUpdates, clientSettingsUpdates),
                ),
              );

              return Stream.concat(
                Stream.make({
                  version: 1 as const,
                  type: "snapshot" as const,
                  config: yield* loadServerConfig,
                }),
                liveUpdates,
              );
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeServerLifecycle,
            Effect.gen(function* () {
              const snapshot = yield* lifecycleEvents.snapshot;
              const snapshotEvents = Array.from(snapshot.events).toSorted(
                (left, right) => left.sequence - right.sequence,
              );
              const liveEvents = lifecycleEvents.stream.pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              );
              return Stream.concat(Stream.fromIterable(snapshotEvents), liveEvents);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.subscribeAuthAccess]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeAuthAccess,
            Effect.gen(function* () {
              const initialSnapshot = yield* loadAuthAccessSnapshot();
              const revisionRef = yield* Ref.make(1);
              const accessChanges: Stream.Stream<
                BootstrapCredentialChange | SessionCredentialChange
              > = Stream.merge(bootstrapCredentials.streamChanges, sessions.streamChanges);

              const liveEvents: Stream.Stream<AuthAccessStreamEvent> = accessChanges.pipe(
                Stream.mapEffect((change) =>
                  Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
                    Effect.map((revision) =>
                      toAuthAccessStreamEvent(change, revision, currentSessionId),
                    ),
                  ),
                ),
              );

              return Stream.concat(
                Stream.make({
                  version: 1 as const,
                  revision: 1,
                  type: "snapshot" as const,
                  payload: initialSnapshot,
                }),
                liveEvents,
              );
            }),
            { "rpc.aggregate": "auth" },
          ),
      });
    }),
  );

export const websocketRpcRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const hardwareLighting = yield* HardwareLightingService;
    const agentBrowserAccessSemaphore = yield* Semaphore.make(1);
    const initialSnapshot = yield* projectionSnapshotQuery.getSnapshotSequence().pipe(Effect.orDie);
    const orchestrationSubscriptionHub = yield* makeOrchestrationSubscriptionHub({
      orchestrationEngine,
      initialCursor: initialSnapshot.snapshotSequence,
    });
    return HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const serverAuth = yield* ServerAuth;
        const sessions = yield* SessionCredentialService;
        const session = yield* serverAuth.authenticateWebSocketUpgrade(request);
        const clientMetadata = deriveAuthClientMetadata({ request });
        const canPublishHardwareLighting = canPublishHardwareLightingFrame({
          role: session.role,
          browser: clientMetadata.browser,
          ipAddress: clientMetadata.ipAddress,
        });
        const rpcWebSocketHttpEffect = yield* RpcServer.toHttpEffectWebsocket(WsRpcGroup, {
          disableTracing: true,
        }).pipe(
          Effect.provide(
            makeWsRpcLayer(
              session.sessionId,
              orchestrationSubscriptionHub,
              hardwareLighting,
              canPublishHardwareLighting,
              agentBrowserAccessSemaphore,
            ).pipe(
              Layer.provideMerge(RpcSerialization.layerJson),
              Layer.provide(ProviderJournalMessageRepairLive),
              Layer.provide(ProviderMaintenanceRunner.layer),
              Layer.provide(
                SourceControlDiscoveryLayer.layer.pipe(
                  Layer.provide(
                    SourceControlProviderRegistry.layer.pipe(
                      Layer.provide(
                        Layer.mergeAll(
                          AzureDevOpsCli.layer,
                          BitbucketApi.layer,
                          GitHubCli.layer,
                          GitLabCli.layer,
                        ),
                      ),
                      Layer.provideMerge(GitVcsDriver.layer),
                      Layer.provide(
                        VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
                      ),
                    ),
                  ),
                  Layer.provide(VcsProcess.layer),
                ),
              ),
            ),
          ),
        );
        return yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () => rpcWebSocketHttpEffect,
          () => sessions.markDisconnected(session.sessionId),
        );
      }).pipe(Effect.catchTag("AuthError", respondToAuthError)),
    );
  }),
).pipe(Layer.provide(HardwareLightingServiceLive));
