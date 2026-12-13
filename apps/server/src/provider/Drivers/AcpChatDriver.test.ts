import {
  ACP_CHAT_PROVIDER_LABELS,
  DEFAULT_SERVER_SETTINGS,
  isAcpChatProviderKind,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@cafecode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { CLUB_ACP_DEFAULT_MODEL } from "../acp/ClubAcpProfiles.ts";
import { BUILT_IN_DRIVERS } from "../builtInDrivers.ts";
import { deriveProviderInstanceConfigMap } from "../Layers/ProviderInstanceRegistryHydration.ts";
import { makeProviderInstanceRegistry } from "../Layers/ProviderInstanceRegistryLive.ts";
import { makeAcpChatDriver } from "./AcpChatDriver.ts";

it("registers the ACP drivers without adding default instances", () => {
  const registered = BUILT_IN_DRIVERS.map((driver) => driver.driverKind).filter(
    isAcpChatProviderKind,
  );
  expect(registered).toEqual(Object.keys(ACP_CHAT_PROVIDER_LABELS));
  expect(Object.keys(deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS))).toEqual([
    "codex",
    "claudeAgent",
    "opencode",
  ]);
});

it.effect("admits explicit instances with independent settings and no native status probe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const gemini = ProviderDriverKind.make("gemini");
      const configuredId = ProviderInstanceId.make("gemini_configured");
      const missingId = ProviderInstanceId.make("gemini_missing");
      const disabledId = ProviderInstanceId.make("gemini_disabled");
      const providerInstances: ProviderInstanceConfigMap = {
        [configuredId]: {
          driver: gemini,
          enabled: true,
          displayName: "Configured Gemini",
          config: { binaryPath: process.execPath, customModels: ["native/model"] },
        },
        [missingId]: { driver: gemini, enabled: true, config: { binaryPath: "agy" } },
        [disabledId]: { driver: gemini },
      };
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [makeAcpChatDriver("gemini")],
        configMap: providerInstances,
      });
      const [configured, missing, disabled] = yield* registry.listInstances;
      expect(configured!.adapter).not.toBe(missing!.adapter);
      expect(configured!.continuationIdentity).not.toEqual(missing!.continuationIdentity);
      const available = yield* configured!.snapshot.refresh;
      expect(available).toMatchObject({
        instanceId: configuredId,
        driver: gemini,
        displayName: "Configured Gemini",
        enabled: true,
        installed: true,
        availability: "available",
        status: "ready",
        version: null,
        auth: { status: "unknown" },
        models: [
          { slug: CLUB_ACP_DEFAULT_MODEL, name: "CLI default", isCustom: false, capabilities: {} },
          { slug: "native/model", isCustom: true, capabilities: {} },
        ],
      });
      expect(available.accountRateLimits).toBeUndefined();
      expect(available.paidUsagePolicy).toBeUndefined();
      expect(configured!.checkAccess).toBeUndefined();
      expect(yield* missing!.snapshot.refresh).toMatchObject({
        instanceId: missingId,
        installed: false,
        availability: "unavailable",
        models: [],
      });
      expect(yield* disabled!.snapshot.refresh).toMatchObject({
        instanceId: disabledId,
        enabled: false,
        status: "disabled",
        models: [],
      });
    }),
  ),
);
