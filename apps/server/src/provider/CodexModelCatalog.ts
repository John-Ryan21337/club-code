import type {
  CodexSettings,
  ModelSelection,
  ProviderInstanceId,
  ServerProvider,
} from "@cafecode/contracts";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@cafecode/shared/model";
import * as Semaphore from "@cafecode/shared/InterruptSafeSemaphore";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

export type CodexServiceTier = "default" | "priority" | "ultrafast";
export type CodexModelCatalog = Pick<ServerProvider, "models" | "modelCatalogSource">;
export type CodexNativeCatalog = Pick<ServerProvider, "models"> & {
  readonly version: string;
};

export function codexRequestedReasoningEffort(
  selection: ModelSelection | undefined,
  instanceId: ProviderInstanceId,
): string | undefined {
  return selection?.instanceId === instanceId
    ? getModelSelectionStringOptionValue(selection, "reasoningEffort")
    : undefined;
}

export function isCodexCliDefaultReasoningEffort(effort: string): boolean {
  return /^(?:cli[\s_-]*)?default$/i.test(effort);
}

/** Null selects the provider default when the catalog offers only CLI default aliases. */
export function resolveCodexReasoningEffort(
  requested: string | undefined,
  model: string | undefined,
  settings: Pick<CodexSettings, "ossMode">,
  catalog: CodexModelCatalog | undefined,
  preferredFallback: "high" | "low",
): string | null | undefined {
  if (requested !== "persistent") return requested;
  if (settings.ossMode || !model) return undefined;

  const entry = catalog?.models.find(({ slug, isCustom }) => slug === model && !isCustom);
  const descriptor = entry?.capabilities?.optionDescriptors?.find(
    (option) => option.id === "reasoningEffort" && option.type === "select",
  );
  if (descriptor?.type !== "select") return undefined;
  if (descriptor.options.some(({ id }) => id === requested)) return requested;

  const concreteChoices = descriptor.options.filter(
    ({ id }) => !isCodexCliDefaultReasoningEffort(id),
  );
  if (descriptor.options.length > 0 && concreteChoices.length === 0) return null;
  return (
    concreteChoices.find(({ id }) => id === preferredFallback)?.id ??
    concreteChoices.find(({ isDefault }) => isDefault)?.id ??
    concreteChoices.find(({ id }) => id === descriptor.currentValue)?.id ??
    concreteChoices[0]?.id
  );
}

export function codexRequestedServiceTier(
  selection: ModelSelection | undefined,
  instanceId: ProviderInstanceId | undefined = selection?.instanceId,
): CodexServiceTier {
  if (!selection || selection.instanceId !== instanceId) return "default";
  const tier = getModelSelectionStringOptionValue(selection, "serviceTier");
  if (tier === "default" || tier === "priority" || tier === "ultrafast") return tier;
  if (selection.options?.some((option) => option.id === "serviceTier")) return "default";
  return getModelSelectionBooleanOptionValue(selection, "fastMode") === true
    ? "priority"
    : "default";
}

export function resolveCodexServiceTier(
  selection: ModelSelection | undefined,
  requested: CodexServiceTier,
  settings: Pick<CodexSettings, "allowPaidUsage" | "ossMode">,
  catalog: CodexModelCatalog | undefined,
): CodexServiceTier {
  if (
    !selection ||
    requested === "default" ||
    !settings.allowPaidUsage ||
    settings.ossMode ||
    catalog?.modelCatalogSource !== "native"
  ) {
    return "default";
  }
  const model = catalog.models.find(({ slug }) => slug === selection.model);
  const supported = model?.capabilities?.optionDescriptors?.some(
    (option) =>
      (requested === "priority" && option.id === "fastMode" && option.type === "boolean") ||
      (option.id === "serviceTier" &&
        option.type === "select" &&
        option.options.some(({ id }) => id === requested)),
  );
  return supported ? requested : "default";
}

const NATIVE_CATALOG_CACHE_MS = 60_000;

export const makeCodexNativeCatalogReader = Effect.fn("makeCodexNativeCatalogReader")(function* (
  readRevision: Effect.Effect<string | undefined>,
  readCatalog: Effect.Effect<CodexNativeCatalog | undefined>,
) {
  const gate = yield* Semaphore.make(1);
  const cache = yield* Ref.make<
    | {
        readonly revision: string;
        readonly readAtMs: number;
        readonly value: CodexNativeCatalog | undefined;
        readonly lastSuccessful: CodexNativeCatalog | undefined;
      }
    | undefined
  >(undefined);
  const getCachedCatalog = Effect.gen(function* () {
    const revision = yield* readRevision;
    const cached = yield* Ref.get(cache);
    return revision !== undefined && cached?.revision === revision
      ? cached.lastSuccessful
      : undefined;
  });
  const refresh = (force = false) =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        const revision = yield* readRevision;
        const cached = yield* Ref.get(cache);
        const now = yield* Clock.currentTimeMillis;
        if (
          !force &&
          revision !== undefined &&
          cached?.revision === revision &&
          now - cached.readAtMs < NATIVE_CATALOG_CACHE_MS
        ) {
          return cached.value;
        }
        const value = yield* readCatalog;
        if (revision !== (yield* readRevision)) return undefined;
        if (revision !== undefined) {
          yield* Ref.set(cache, {
            revision,
            readAtMs: now,
            value,
            lastSuccessful:
              value ?? (cached?.revision === revision ? cached.lastSuccessful : undefined),
          });
        }
        return value;
      }),
    );
  return { getCachedCatalog, refresh, clear: gate.withPermits(1)(Ref.set(cache, undefined)) };
});
