// @effect-diagnostics nodeBuiltinImport:off
import { createHmac, randomBytes } from "node:crypto";
import {
  GROK_API_DRIVER_KIND,
  GROK_API_KEY_NAME,
  GROK_API_LABEL,
  GrokApiSettings,
  type ServerProvider,
} from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../../serverSettings.ts";
import { makeGrokAdapter } from "../grok/GrokAdapter.ts";
import { defaultProviderContinuationIdentity, type ProviderDriver } from "../ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import { buildServerProvider } from "../providerSnapshot.ts";
import { chatOnlyTextGeneration } from "./chatOnlyTextGeneration.ts";

const decodeSettings = Schema.decodeSync(GrokApiSettings);

export const GrokApiDriver: ProviderDriver<GrokApiSettings, ServerSettingsService> = {
  driverKind: GROK_API_DRIVER_KIND,
  metadata: { displayName: GROK_API_LABEL },
  configSchema: GrokApiSettings,
  defaultConfig: () => decodeSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      const salt = randomBytes(32);
      const credentialFingerprint = (value: string) =>
        createHmac("sha256", salt).update(value).digest("hex");
      const [credential] = environment;
      const fingerprint =
        enabled &&
        config.allowPaidUsage &&
        config.model &&
        environment.length === 1 &&
        credential?.name === GROK_API_KEY_NAME &&
        credential.sensitive &&
        credential.valueRedacted &&
        credential.value
          ? credentialFingerprint(credential.value)
          : undefined;
      const readKey = fingerprint
        ? settings.readGrokApiCredentials(instanceId).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.map((current) =>
              current?.model === config.model && credentialFingerprint(current.key) === fingerprint
                ? current.key
                : undefined,
            ),
          )
        : Effect.succeed(undefined);
      const adapter = yield* makeGrokAdapter({
        instanceId,
        enabled: fingerprint !== undefined,
        model: config.model,
        resolveKey: () => Effect.runPromise(readKey),
      });
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: GROK_API_DRIVER_KIND,
        instanceId,
      });
      const inspectConfiguration = Effect.gen(function* () {
        const configured = Boolean(yield* readKey);
        const message = !enabled
          ? "Grok API is disabled."
          : !config.allowPaidUsage
            ? "Allow paid xAI API requests to use this provider."
            : configured
              ? "Send a Supervised text chat to verify access. xAI can charge for each request."
              : "Set the xAI model ID and API key to use this provider.";
        return {
          ...buildServerProvider({
            presentation: {
              displayName: displayName ?? GROK_API_LABEL,
              showInteractionModeToggle: false,
            },
            enabled,
            checkedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
            models: configured
              ? [{ slug: config.model, name: config.model, isCustom: false, capabilities: {} }]
              : [],
            probe: {
              installed: configured,
              version: null,
              status: configured ? "ready" : "error",
              auth: { status: "unknown" },
              message,
            },
          }),
          instanceId,
          driver: GROK_API_DRIVER_KIND,
          ...(accentColor ? { accentColor } : {}),
          continuation: { groupKey: continuationIdentity.continuationKey },
          availability: enabled && !configured ? "unavailable" : "available",
          ...(enabled && !configured ? { unavailableReason: message } : {}),
        } satisfies ServerProvider;
      });

      return {
        instanceId,
        driverKind: GROK_API_DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot: {
          maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
            provider: GROK_API_DRIVER_KIND,
            packageName: null,
          }),
          getSnapshot: inspectConfiguration,
          refresh: inspectConfiguration,
          streamChanges: Stream.never,
        },
        adapter,
        textGeneration: chatOnlyTextGeneration,
      };
    }),
};
