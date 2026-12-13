import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cafecode/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@cafecode/contracts/settings";
import { describe, expect, it } from "vitest";
import { deriveProviderInstanceEntries } from "./providerInstances";
import {
  getAppModelOptionsForInstance,
  resolveAppModelSelection,
  resolveAppModelSelectionForInstance,
  resolveAppModelSelectionState,
} from "./modelSelection";

function provider(input: {
  provider?: ProviderDriverKind;
  instanceId: string;
  models?: ReadonlyArray<string>;
}): ServerProvider {
  const driver =
    input.provider ??
    (input.instanceId.startsWith("claude_")
      ? ProviderDriverKind.make("claudeAgent")
      : ProviderDriverKind.make("codex"));
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: (input.models ?? []).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

function settingsWithProviderInstances(): UnifiedSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: [] },
      },
      [ProviderInstanceId.make("claude_openrouter")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: ["openai/gpt-5.5"] },
      },
    },
  };
}

describe("model selection before provider hydration", () => {
  it("preserves an explicit Codex selection instead of replacing it with Astra", () => {
    expect(
      resolveAppModelSelection(
        ProviderDriverKind.make("codex"),
        DEFAULT_UNIFIED_SETTINGS,
        [],
        "gpt-5.6-sol",
      ),
    ).toBe("gpt-5.6-sol");
    expect(
      resolveAppModelSelection(
        ProviderDriverKind.make("codex"),
        DEFAULT_UNIFIED_SETTINGS,
        [],
        null,
      ),
    ).toBe("gpt-6-astra");
  });
});

describe("instance-scoped model selection", () => {
  it("keeps newly discovered 6.2 models selectable with older saved model preferences", () => {
    const instanceId = ProviderInstanceId.make("codex_personal");
    const providers = [
      provider({ instanceId: "codex", models: ["gpt-6-astra"] }),
      provider({
        instanceId,
        models: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-astra"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerModelPreferences: {
        [instanceId]: {
          hiddenModels: ["gpt-6-astra"],
          modelOrder: ["gpt-6.1-sol", "gpt-6-astra"],
        },
      },
    };
    const entry = deriveProviderInstanceEntries(providers).find(
      (candidate) => candidate.instanceId === instanceId,
    )!;

    expect(getAppModelOptionsForInstance(settings, entry).map((option) => option.slug)).toEqual([
      "gpt-6.1-sol",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
    ]);
    for (const slug of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
      expect(resolveAppModelSelectionForInstance(instanceId, settings, providers, slug)).toBe(slug);
    }
    const defaultEntry = deriveProviderInstanceEntries(providers)[0]!;
    expect(
      getAppModelOptionsForInstance(settings, defaultEntry).map((option) => option.slug),
    ).toEqual(["gpt-6-astra"]);
  });

  it("keeps custom models on the provider instance that declared them", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const entries = deriveProviderInstanceEntries(providers);
    const stock = entries.find((entry) => entry.instanceId === "claudeAgent")!;
    const openrouter = entries.find((entry) => entry.instanceId === "claude_openrouter")!;

    expect(
      getAppModelOptionsForInstance(settingsWithProviderInstances(), stock).map(
        (option) => option.slug,
      ),
    ).not.toContain("openai/gpt-5.5");
    expect(
      getAppModelOptionsForInstance(settingsWithProviderInstances(), openrouter).map(
        (option) => option.slug,
      ),
    ).toContain("openai/gpt-5.5");
  });

  it("uses only the callable server inventory for LM Studio instances", () => {
    const lmStudio = deriveProviderInstanceEntries([
      provider({
        instanceId: "lmstudio",
        models: ["local/gpt-oss-20b"],
      }),
    ])[0]!;
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("lmstudio")]: {
          driver: ProviderDriverKind.make("codex"),
          config: {
            ossMode: true,
            ossBaseUrl: "http://127.0.0.1:1234/v1",
            customModels: ["gpt-5.6-sol", "opencode/cloud-model"],
          },
        },
      },
    };

    expect(getAppModelOptionsForInstance(settings, lmStudio).map((option) => option.slug)).toEqual([
      "local/gpt-oss-20b",
    ]);
  });

  it("resolves a custom slug against the selected custom instance", () => {
    const providers = [
      provider({ provider: ProviderDriverKind.make("claudeAgent"), instanceId: "claudeAgent" }),
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claude_openrouter",
      }),
    ];

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claude_openrouter"),
        settingsWithProviderInstances(),
        providers,
        "openai/gpt-5.5",
      ),
    ).toBe("openai/gpt-5.5");
  });

  it("hides server models from the instance option list", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };
    const stock = deriveProviderInstanceEntries(providers).find(
      (entry) => entry.instanceId === "claudeAgent",
    )!;

    expect(getAppModelOptionsForInstance(settings, stock).map((option) => option.slug)).toEqual([
      "claude-sonnet-4-6",
    ]);
  });

  it("applies persisted per-instance model ordering", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: [],
          modelOrder: ["claude-haiku-4-5", "claude-opus-4-6"],
        },
      },
    };
    const stock = deriveProviderInstanceEntries(providers).find(
      (entry) => entry.instanceId === "claudeAgent",
    )!;

    expect(getAppModelOptionsForInstance(settings, stock).map((option) => option.slug)).toEqual([
      "claude-haiku-4-5",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]);
  });

  it("falls back when the selected model is hidden", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settings,
        providers,
        "claude-opus-4-6",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  it("falls back instead of resolving a custom slug against the wrong instance", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settingsWithProviderInstances(),
        providers,
        "openai/gpt-5.5",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  it("preserves custom provider instances in settings model selection", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      textGenerationModelSelection: {
        instanceId: ProviderInstanceId.make("claude_openrouter"),
        model: "openai/gpt-5.5",
      },
    };

    expect(resolveAppModelSelectionState(settings, providers)).toEqual({
      instanceId: ProviderInstanceId.make("claude_openrouter"),
      model: "openai/gpt-5.5",
    });
  });

  it("keeps interactive ACP instances out of automatic text generation", () => {
    const axiomId = ProviderInstanceId.make("axiom_work");
    const providers = [
      provider({
        provider: ProviderDriverKind.make("axiom"),
        instanceId: axiomId,
        models: ["native-default"],
      }),
      provider({ instanceId: "codex", models: ["gpt-6-astra"] }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      textGenerationModelSelection: { instanceId: axiomId, model: "native-default" },
    };
    expect(resolveAppModelSelectionState(settings, providers)).toMatchObject({
      instanceId: ProviderInstanceId.make("codex"),
    });
    expect(resolveAppModelSelectionForInstance(axiomId, settings, providers, null)).toBe(
      "native-default",
    );
  });
});
