import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CodexSettings } from "@cafecode/contracts";

import {
  buildCodexProviderAppServerArgs,
  fallbackCodexModelsFromSettings,
  parseCodexModelListResponse,
  requestAllCodexModels,
} from "./CodexProvider.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

describe("parseCodexModelListResponse", () => {
  it("orders the native default first when it is delivered on a later page", async () => {
    const base = {
      defaultReasoningEffort: "high",
      description: "Astra",
      displayName: "Astra",
      hidden: false,
      supportedReasoningEfforts: [],
    };
    const cursors: (string | undefined)[] = [];
    const models = await Effect.runPromise(
      requestAllCodexModels((cursor) => {
        cursors.push(cursor);
        return Effect.succeed(
          cursor
            ? {
                data: [{ ...base, id: "astra", model: "astra", isDefault: true }],
                nextCursor: null,
              }
            : {
                data: [{ ...base, id: "sol", model: "sol", isDefault: false }],
                nextCursor: "next",
              },
        );
      }),
    );
    expect(cursors).toEqual([undefined, "next"]);
    expect(models.map(({ slug }) => slug)).toEqual(["astra", "sol"]);
  });
  it("places the 6.3 Astra fallback first only on a compatible CLI", () => {
    const settings = decodeCodexSettings({ customModels: ["custom-model"] });
    const models = fallbackCodexModelsFromSettings(settings, "0.177.3");
    expect(models[0]?.slug).toBe("gpt-6.3-astra");
    expect(models[0]?.capabilities?.optionDescriptors).toContainEqual(
      expect.objectContaining({
        id: "reasoningEffort",
        options: expect.arrayContaining([{ id: "persistent", label: "Persistent" }]),
      }),
    );
    expect(models.at(-1)?.capabilities?.optionDescriptors).not.toContainEqual(
      expect.objectContaining({
        id: "reasoningEffort",
        options: expect.arrayContaining([expect.objectContaining({ id: "persistent" })]),
      }),
    );
    for (const version of [undefined, "0.177.2", "0.177.3-alpha.1"]) {
      expect(
        fallbackCodexModelsFromSettings(settings, version).map(({ slug }) => slug),
      ).not.toContain("gpt-6.3-astra");
    }
  });

  it("uses the native default and explicit tier catalog instead of a deprecated Fast alias", () => {
    const base = {
      defaultReasoningEffort: "high",
      description: "Astra",
      displayName: "GPT-6.3-Astra",
      hidden: false,
      supportedReasoningEfforts: [{ description: "High", reasoningEffort: "high" }],
    };
    const models = parseCodexModelListResponse({
      data: [
        {
          ...base,
          id: "legacy",
          model: "legacy",
          isDefault: false,
          additionalSpeedTiers: ["fast"],
        },
        {
          ...base,
          id: "gpt-6.3-astra",
          model: "gpt-6.3-astra",
          isDefault: true,
          additionalSpeedTiers: ["fast"],
          serviceTiers: [],
        },
      ],
      nextCursor: null,
    });
    expect(models.map(({ slug }) => slug)).toEqual(["gpt-6.3-astra", "legacy"]);
    expect(models[0]?.capabilities?.optionDescriptors?.map(({ id }) => id)).toEqual([
      "reasoningEffort",
      "contextWindow",
    ]);
    expect(models[1]?.capabilities?.optionDescriptors?.map(({ id }) => id)).toContain("fastMode");
  });

  it("preserves hosted Astra Persistent reasoning and Bedrock model IDs", () => {
    const common = {
      defaultReasoningEffort: "low",
      description: "Astra",
      displayName: "GPT-6.3-Astra",
      hidden: false,
      supportedReasoningEfforts: [
        { description: "Low", reasoningEffort: "low" },
        { description: "High", reasoningEffort: "high" },
      ],
    };
    const [hosted, bedrock] = parseCodexModelListResponse({
      data: [
        {
          ...common,
          id: "gpt-6.3-astra",
          model: "gpt-6.3-astra",
          isDefault: true,
          supportedReasoningEfforts: [
            ...common.supportedReasoningEfforts,
            { description: "Keep working on long-running tasks", reasoningEffort: "persistent" },
          ],
          defaultServiceTier: "priority",
          serviceTiers: [{ id: "priority", name: "Fast", description: "Uses more credits" }],
        },
        {
          ...common,
          id: "global.openai.gpt-6.3-astra",
          model: "global.openai.gpt-6.3-astra",
          isDefault: false,
          serviceTiers: [],
        },
      ],
      nextCursor: null,
    });
    expect(hosted?.capabilities?.optionDescriptors).toMatchObject([
      {
        id: "reasoningEffort",
        options: expect.arrayContaining([{ id: "persistent", label: "Persistent" }]),
      },
      { id: "contextWindow", currentValue: "200k" },
      { id: "fastMode" },
    ]);
    expect(bedrock?.slug).toBe("global.openai.gpt-6.3-astra");
    expect(bedrock?.capabilities?.optionDescriptors).toMatchObject([
      { id: "reasoningEffort", options: [{ id: "low" }, { id: "high" }] },
      { id: "contextWindow", currentValue: "200k" },
    ]);
  });

  it("offers the 6.2 models on a compatible cold start without duplicate custom entries", () => {
    const settings = decodeCodexSettings({ customModels: ["gpt-6.2-sol"] });
    const models = fallbackCodexModelsFromSettings(settings, "0.169.1");
    expect(models.slice(0, 2).map((model) => model.slug)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra"]);
    expect(models.filter((model) => model.slug === "gpt-6.2-sol")).toHaveLength(1);
    for (const model of models.slice(0, 2)) {
      expect(model.capabilities?.optionDescriptors).toContainEqual(
        expect.objectContaining({
          id: "reasoningEffort",
          options: expect.arrayContaining([
            expect.objectContaining({ id: "high" }),
            expect.objectContaining({ id: "ultra" }),
          ]),
        }),
      );
      expect(
        model.capabilities?.optionDescriptors?.some((option) => option.id === "serviceTier"),
      ).toBe(false);
    }
    for (const version of [undefined, "invalid", "0.169.0", "0.169.1-alpha.1"]) {
      expect(
        fallbackCodexModelsFromSettings(decodeCodexSettings({}), version).some((model) =>
          model.slug.startsWith("gpt-6.2-"),
        ),
      ).toBe(false);
    }
  });
  it("offers Ultra Fast only when the model advertises that exact tier", () => {
    for (const extraTier of ["ultrafast", "unknown-paid-tier"]) {
      const [model] = parseCodexModelListResponse({
        data: [
          {
            defaultReasoningEffort: "high",
            description: "Test model",
            displayName: "Test",
            hidden: false,
            id: "test",
            isDefault: false,
            model: "test",
            supportedReasoningEfforts: [{ description: "High", reasoningEffort: "high" }],
            serviceTiers: [
              { id: "priority", name: "Fast", description: "Fast" },
              { id: extraTier, name: "Extra", description: "Extra" },
            ],
          },
        ],
        nextCursor: null,
      });
      const descriptors = model?.capabilities?.optionDescriptors ?? [];
      if (extraTier === "ultrafast") {
        expect(descriptors.find((option) => option.id === "serviceTier")).toMatchObject({
          type: "select",
          currentValue: "default",
          options: [
            { id: "default", label: "Standard", isDefault: true },
            { id: "priority", label: "Fast" },
            { id: "ultrafast", label: "Ultra Fast" },
          ],
        });
        expect(descriptors.some((option) => option.id === "fastMode")).toBe(false);
      } else {
        expect(descriptors.some((option) => option.id === "serviceTier")).toBe(false);
        expect(descriptors.some((option) => option.id === "fastMode")).toBe(true);
      }
    }
  });
  it.each(["gcp", "amazon-bedrock", "amazon-bedrock-runtime"] as const)(
    "uses native %s for discovery while preserving LM Studio precedence",
    (modelProvider) => {
      expect(buildCodexProviderAppServerArgs(false, modelProvider)).toEqual([
        "app-server",
        "-c",
        `model_provider="${modelProvider}"`,
      ]);
      expect(buildCodexProviderAppServerArgs(true, modelProvider)).toEqual([
        "--oss",
        "--local-provider",
        "lmstudio",
        "-c",
        'model_provider="lmstudio"',
        "app-server",
      ]);
    },
  );
  it("discovers Astra Fast support from the 0.154.0 service tier", () => {
    const [astra] = parseCodexModelListResponse({
      data: [
        {
          defaultReasoningEffort: "medium",
          description: "Latest Codex model",
          displayName: "GPT-6-Astra",
          hidden: false,
          id: "gpt-6-astra",
          isDefault: true,
          model: "gpt-6-astra",
          supportedReasoningEfforts: [
            { description: "Medium reasoning", reasoningEffort: "medium" },
            { description: "Ultra reasoning", reasoningEffort: "ultra" },
          ],
          serviceTiers: [{ id: "priority", name: "Fast", description: "Priority processing" }],
        },
      ],
      nextCursor: null,
    });

    expect(astra).toMatchObject({
      slug: "gpt-6-astra",
      name: "GPT-6-Astra",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          { id: "reasoningEffort", currentValue: "medium" },
          { id: "contextWindow", currentValue: "200k" },
          { id: "fastMode", type: "boolean" },
        ],
      },
    });
  });

  it("lists Astra first in the cold-start fallback", () => {
    const models = fallbackCodexModelsFromSettings(
      decodeCodexSettings({ customModels: ["gpt-6-astra"] }),
    );
    expect(models[0]).toMatchObject({
      slug: "gpt-6-astra",
      name: "GPT-6-Astra",
      isCustom: false,
    });
    expect(models.filter((model) => model.slug === "gpt-6-astra")).toHaveLength(1);
  });

  it("exposes Terra 6.1 only after a compatible CLI is detected", () => {
    const settings = decodeCodexSettings({});
    for (const version of [
      undefined,
      null,
      "unavailable",
      "0.163.0",
      "0.164.0",
      "0.165.0-alpha.1",
    ]) {
      expect(
        fallbackCodexModelsFromSettings(settings, version).some(
          (model) => model.slug === "gpt-6.1-terra",
        ),
      ).toBe(false);
    }
    const terra = fallbackCodexModelsFromSettings(settings, "0.165.0").find(
      (model) => model.slug === "gpt-6.1-terra",
    );
    const reasoning = terra?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.id === "reasoningEffort",
    );
    expect(reasoning?.type).toBe("select");
    if (reasoning?.type !== "select") throw new Error("Missing Terra reasoning options");
    expect(reasoning.currentValue).toBe("low");
    expect(reasoning.options.map((option) => option.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    expect(terra?.capabilities?.optionDescriptors).toContainEqual({
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    });
  });

  it("preserves Codex model specialty metadata for provider safety policy", () => {
    const models = parseCodexModelListResponse({
      data: [
        {
          defaultReasoningEffort: "high",
          description: "Security-specialized model",
          displayName: "Security Model",
          hidden: false,
          id: "security-model",
          isDefault: false,
          model: "security-model",
          modelSpecialty: "cyber",
          supportedReasoningEfforts: [
            {
              description: "Thorough reasoning",
              reasoningEffort: "high",
            },
          ],
        },
      ],
      nextCursor: null,
    });

    expect(models).toHaveLength(1);
    expect(models[0]?.modelSpecialty).toBe("cyber");
  });
});
