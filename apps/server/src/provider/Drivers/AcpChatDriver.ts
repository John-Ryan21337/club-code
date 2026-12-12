import {
  ACP_CHAT_PROVIDER_LABELS,
  type AcpChatProviderKind,
  AcpProviderSettings,
  ProviderDriverKind,
  type ServerProvider,
  TextGenerationError,
} from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { TextGenerationShape } from "../../textGeneration/TextGeneration.ts";
import { makeClubAcpAdapter } from "../acp/ClubAcpAdapter.ts";
import {
  CLUB_ACP_DEFAULT_MODEL,
  resolveClubAcpExecutable,
  resolveClubAcpLaunch,
} from "../acp/ClubAcpProfiles.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import { defaultProviderContinuationIdentity, type ProviderDriver } from "../ProviderDriver.ts";
import { ProviderDriverError } from "../Errors.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import { buildServerProvider, providerModelsFromSettings } from "../providerSnapshot.ts";

const decodeSettings = Schema.decodeSync(AcpProviderSettings);

function unsupportedTextGeneration(operation: keyof TextGenerationShape) {
  return () =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Select a provider that supports automatic text generation.",
      }),
    );
}

const textGeneration: TextGenerationShape = {
  generateCommitMessage: unsupportedTextGeneration("generateCommitMessage"),
  generatePrContent: unsupportedTextGeneration("generatePrContent"),
  generateBranchName: unsupportedTextGeneration("generateBranchName"),
  generateThreadTitle: unsupportedTextGeneration("generateThreadTitle"),
  generateAtmosphereCommands: unsupportedTextGeneration("generateAtmosphereCommands"),
};

export function makeAcpChatDriver(kind: AcpChatProviderKind): ProviderDriver<AcpProviderSettings> {
  const driverKind = ProviderDriverKind.make(kind);
  const label = ACP_CHAT_PROVIDER_LABELS[kind];

  return {
    driverKind,
    metadata: { displayName: label },
    configSchema: AcpProviderSettings,
    defaultConfig: () => decodeSettings({}),
    create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
      Effect.gen(function* () {
        const continuationIdentity = defaultProviderContinuationIdentity({
          driverKind,
          instanceId,
        });
        const models = providerModelsFromSettings(
          [
            {
              slug: CLUB_ACP_DEFAULT_MODEL,
              name: "CLI default",
              isCustom: false,
              capabilities: {},
            },
          ],
          driverKind,
          config.customModels,
          {},
        );
        const inspectExecutable = Effect.gen(function* () {
          // Status refreshes may check the selected file. Only a requested
          // session can launch the CLI and negotiate the protocol.
          const installed = enabled
            ? yield* Effect.tryPromise(() => resolveClubAcpExecutable(config.binaryPath)).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              )
            : false;
          const checkedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
          const message = !enabled
            ? `${label} is disabled.`
            : installed
              ? "Start a chat to verify access. If sign-in is required, use the provider CLI."
              : "Enter the absolute path to the installed provider executable.";
          return {
            ...buildServerProvider({
              presentation: { displayName: displayName ?? label, showInteractionModeToggle: false },
              enabled,
              checkedAt,
              models: installed ? models : [],
              probe: {
                installed,
                version: null,
                status: installed ? "ready" : "error",
                auth: { status: "unknown" },
                message,
              },
            }),
            instanceId,
            driver: driverKind,
            ...(accentColor ? { accentColor } : {}),
            continuation: { groupKey: continuationIdentity.continuationKey },
            availability: installed || !enabled ? "available" : "unavailable",
            ...(enabled && !installed ? { unavailableReason: message } : {}),
          } satisfies ServerProvider;
        });

        const adapter = yield* makeClubAcpAdapter({
          provider: driverKind,
          instanceId,
          enabled,
          launch: (input) =>
            resolveClubAcpLaunch(kind, {
              ...input,
              binaryPath: config.binaryPath,
              environment: mergeProviderInstanceEnvironment(environment),
            }),
        });
        const snapshot = yield* makeManagedServerProvider({
          maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
            provider: driverKind,
            packageName: null,
          }),
          getSettings: Effect.succeed(config),
          streamSettings: Stream.never,
          haveSettingsChanged: () => false,
          initialSnapshot: () => inspectExecutable,
          checkProvider: inspectExecutable,
          probePolicy: { initialRefresh: "external", externalInitialRefreshFallback: null },
          refreshInterval: null,
        }).pipe(
          Effect.mapError(
            () =>
              new ProviderDriverError({
                driver: driverKind,
                instanceId,
                detail: "Failed to initialize the provider status.",
              }),
          ),
        );

        return {
          instanceId,
          driverKind,
          continuationIdentity,
          displayName,
          accentColor,
          enabled,
          snapshot,
          adapter,
          textGeneration,
        };
      }),
  };
}
