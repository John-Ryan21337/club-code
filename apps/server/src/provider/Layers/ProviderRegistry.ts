/**
 * ProviderRegistryLive — aggregates per-instance snapshot streams into a
 * single materialized list.
 *
 * Historically this Layer composed four per-kind Live Layers
 * (`CodexProviderLive`, `ClaudeProviderLive`, …) that each exposed a
 * `ServerProviderShape`. Those Lives were deleted during the driver /
 * instance refactor — every driver now carries its `snapshot: ServerProviderShape`
 * bundled onto the `ProviderInstance` the registry produces.
 *
 * Each configured instance (including multi-instance setups like
 * `codex_personal` + `codex_work`) contributes one `ProviderSnapshotSource`,
 * keyed by `instanceId`. Instances whose driver is unavailable or whose
 * config failed to decode are merged from `instanceRegistry.listUnavailable`
 * as shadow snapshots so the UI can render their exact unavailable reason.
 *
 * Cache paths on disk are now keyed by `instanceId`. Because
 * `defaultInstanceIdForDriver(kind) === kind` for built-in kinds, existing
 * `<kind>.json` files remain the on-disk location for that driver's default
 * instance. Identity-less legacy cache contents are ignored and replaced by
 * the first live refresh.
 *
 * @module ProviderRegistryLive
 */
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAccountRateLimitSnapshot,
  type ServerProviderAccountRateLimitWindow,
  ServerProviderRateLimitResetCreditError,
  type ServerProviderUpdateState,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Semaphore from "@cafecode/shared/InterruptSafeSemaphore";

import { ServerConfig } from "../../config.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import { ProviderRegistry, type ProviderRegistryShape } from "../Services/ProviderRegistry.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "../providerStatusCache.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import type { ProviderSnapshotSource } from "../builtInProviderCatalog.ts";
import {
  DEFAULT_PROVIDER_INCONCLUSIVE_FAILURE_THRESHOLD,
  hasConclusiveProviderAuthState,
  reconcileInconclusiveProviderProbeStreak,
  retainConclusiveProviderState,
} from "../providerProbePolicy.ts";
import {
  hasProviderAccountBindingChanged,
  isSameAuthenticatedProviderAccount,
} from "../providerAccountBinding.ts";

/**
 * Status probes spawn provider-owned subprocesses and may read shared auth
 * homes. Bound startup/rebuild admission across the whole registry so a
 * multi-instance configuration cannot create a CPU/I/O thundering herd.
 */
export const INITIAL_PROVIDER_REFRESH_CONCURRENCY = 2;

const loadProviders = (
  providerSources: ReadonlyArray<ProviderSnapshotSource>,
): Effect.Effect<ReadonlyArray<ServerProvider>> =>
  Effect.forEach(
    providerSources,
    (providerSource) =>
      providerSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(providerSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualProviderMaintenanceCapabilities = (provider: ProviderDriverKind) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const mergeProviderModels = (
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  if (nextModels.length === 0 && previousModels.length > 0) {
    return previousModels;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel || hasModelCapabilities(model) || !hasModelCapabilities(previousModel)) {
      return model;
    }
    return {
      ...model,
      capabilities: previousModel.capabilities,
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return [...mergedModels, ...previousModels.filter((model) => !nextSlugs.has(model.slug))];
};

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
): ServerProvider => {
  if (!previousProvider) {
    return nextProvider;
  }
  // Explicit refresh enriches the same health observation. Its direct response
  // can arrive before the earlier health snapshot on the provider stream.
  if (
    previousProvider.driver === ProviderDriverKind.make("codex") &&
    nextProvider.driver === previousProvider.driver &&
    (previousProvider.modelCatalogSource === "native" ||
      nextProvider.modelCatalogSource === "native")
  ) {
    const previousObservedAt =
      previousProvider.probeDiagnostics?.lastFinishedAt ?? previousProvider.checkedAt;
    const nextObservedAt = nextProvider.probeDiagnostics?.lastFinishedAt ?? nextProvider.checkedAt;
    if (
      nextObservedAt < previousObservedAt ||
      (nextObservedAt === previousObservedAt &&
        previousProvider.modelCatalogSource === "native" &&
        nextProvider.modelCatalogSource !== "native" &&
        nextProvider.version === previousProvider.version &&
        !hasProviderAccountBindingChanged(previousProvider.auth, nextProvider.auth))
    ) {
      return previousProvider;
    }
  }

  // A backend restart hydrates the last conclusive provider snapshot from the
  // private status cache, while the newly-created managed provider begins its
  // own consecutive-attempt counter at zero. Apply the same bounded retention
  // rule at this merge boundary so one or two startup timeouts do not create a
  // false auth-loss banner; the third timeout still becomes visible.
  const streakReconciledProvider = reconcileInconclusiveProviderProbeStreak(
    previousProvider,
    nextProvider,
  );
  const retainedInconclusive =
    streakReconciledProvider.probeDiagnostics?.lastOutcome === "inconclusive" &&
    streakReconciledProvider.probeDiagnostics.consecutiveInconclusiveCount <
      DEFAULT_PROVIDER_INCONCLUSIVE_FAILURE_THRESHOLD &&
    hasConclusiveProviderAuthState(previousProvider);
  const reconciledProvider = retainedInconclusive
    ? retainConclusiveProviderState(previousProvider, streakReconciledProvider)
    : streakReconciledProvider;

  return {
    ...reconciledProvider,
    // Codex cloud and Codex OSS are different model catalogs even when
    // they share an instance id. Never carry cloud slugs into LM Studio
    // (or stale local slugs back into cloud mode) across a settings-driven
    // instance rebuild. LM Studio's current `/v1/models` response is also
    // authoritative on every refresh: preserving or appending models from
    // an older local snapshot would keep unloaded models selectable after
    // an empty, partial, failed, or authentication-required discovery.
    //
    // This decision reads the raw incoming `nextProvider` auth rather than the
    // retention-reconciled one: inconclusive retention republishes the previous
    // auth identity, which would otherwise make an OSS -> cloud rebuild look
    // like an unchanged catalog and merge cloud slugs into LM Studio's list.
    // An inconclusive probe still reveals the instance's mode: OSS snapshots
    // carry `auth.type: "local"` unconditionally, so a missing type means a
    // cloud probe. After an OSS -> cloud rebuild the cloud catalog must replace
    // the LM Studio list even while auth presentation is retained.
    models:
      (nextProvider.driver === ProviderDriverKind.make("codex") &&
        (nextProvider.auth.type === "local" ||
          nextProvider.modelCatalogSource === "native" ||
          previousProvider.modelCatalogSource === "native")) ||
      (previousProvider.driver === ProviderDriverKind.make("codex") &&
        nextProvider.driver === ProviderDriverKind.make("codex") &&
        previousProvider.auth.type !== nextProvider.auth.type &&
        previousProvider.auth.type === "local")
        ? reconciledProvider.models
        : mergeProviderModels(previousProvider.models, reconciledProvider.models),
    // Carry forward a known-good event-sourced or polled account snapshot
    // when a same-account refresh omits it (for example, a transient usage
    // endpoint failure). Never carry it across logout or observable account
    // identity churn.
    //
    // Codex is different: its account-usage snapshots are account-bound probe
    // results from upstream `account/rateLimits/read` or the equivalent usage
    // endpoint. Upstream TUI clears account-derived reset/usage state on account
    // changes, and an omitted Codex usage snapshot after auth churn should render
    // as unknown instead of preserving stale percentages from a previous account.
    //
    // Retention already restores the previous account usage alongside the
    // previous auth identity, so this branch only fires for conclusive probes.
    ...(reconciledProvider.accountRateLimits === undefined &&
    previousProvider.accountRateLimits !== undefined &&
    nextProvider.driver !== ProviderDriverKind.make("codex") &&
    previousProvider.driver === nextProvider.driver &&
    isSameAuthenticatedProviderAccount(previousProvider.auth, nextProvider.auth)
      ? { accountRateLimits: previousProvider.accountRateLimits }
      : {}),
  };
};

export const mergeProviderSnapshots = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> => {
  const mergedProviders = new Map(
    previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
  );

  for (const provider of nextProviders) {
    mergedProviders.set(
      snapshotInstanceKey(provider),
      mergeProviderSnapshot(mergedProviders.get(snapshotInstanceKey(provider)), provider),
    );
  }

  return orderProviderSnapshots([...mergedProviders.values()]);
};

export const mergeProviderAccountRateLimitWindow = (
  provider: ServerProvider,
  input: {
    readonly limitId?: string;
    readonly limitName?: string;
    readonly reachedType?: string | null;
    readonly slot: "primary" | "secondary";
    readonly window: ServerProviderAccountRateLimitWindow;
    readonly checkedAt: string;
  },
): ServerProvider => {
  const previousRateLimits = provider.accountRateLimits;
  const previousByLimitId = previousRateLimits?.rateLimitsByLimitId;
  const limitId = input.limitId ?? "claude";
  const baseSnapshot = input.limitId
    ? (previousByLimitId?.[limitId] ?? {
        limitId,
        ...(input.limitName ? { limitName: input.limitName } : {}),
      })
    : (previousByLimitId?.claude ?? previousRateLimits?.rateLimits ?? {});
  const eventWindow: ServerProviderAccountRateLimitWindow = {
    ...input.window,
    checkedAt: input.checkedAt,
  };
  const nextSnapshot: ServerProviderAccountRateLimitSnapshot =
    input.slot === "primary"
      ? { ...baseSnapshot, primary: eventWindow }
      : { ...baseSnapshot, secondary: eventWindow };
  return {
    ...provider,
    accountRateLimits: {
      rateLimits: input.limitId ? (previousRateLimits?.rateLimits ?? {}) : nextSnapshot,
      ...(previousRateLimits?.claudeAccount
        ? {
            claudeAccount:
              input.slot === "primary" &&
              !input.limitId &&
              previousRateLimits.claudeAccount.plan === "ultra"
                ? {
                    ...previousRateLimits.claudeAccount,
                    verification: "pending" as const,
                    fiveHourLimit: "applies" as const,
                    checkedAt: input.checkedAt,
                  }
                : previousRateLimits.claudeAccount,
          }
        : {}),
      rateLimitsByLimitId: {
        ...previousByLimitId,
        // Claude's polled snapshot uses this canonical key. Update it as
        // well as the legacy top-level snapshot so renderers cannot prefer
        // stale keyed data over the fresh event.
        [limitId]: {
          ...nextSnapshot,
          ...(input.reachedType !== undefined ? { rateLimitReachedType: input.reachedType } : {}),
        },
      },
      ...(previousRateLimits?.rateLimitResetCredits !== undefined
        ? { rateLimitResetCredits: previousRateLimits.rateLimitResetCredits }
        : {}),
      ...(previousRateLimits?.paidUsage !== undefined
        ? { paidUsage: previousRateLimits.paidUsage }
        : {}),
      checkedAt: input.checkedAt,
    },
  };
};

export const selectProvidersByKind = (
  providers: ReadonlyArray<ServerProvider>,
  providerKinds: ReadonlySet<ProviderDriverKind>,
): ReadonlyArray<ServerProvider> =>
  providers.filter((provider) => providerKinds.has(provider.driver));

export const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean => !Equal.equals(previousProviders, nextProviders);

const correlateSnapshotWithSource = (
  source: ProviderSnapshotSource,
  snapshot: ServerProvider,
): Effect.Effect<ServerProvider> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

/**
 * Key a snapshot for aggregation and persistence. Snapshot sources
 * must be correlated by instance id before reaching this map; missing
 * identities are defects, not runtime routing fallbacks.
 */
const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

// Project a live `ProviderInstance` into the aggregator's consumption
// shape. Each call re-captures the instance's `snapshot` closures, so
// after `ProviderInstanceRegistry` rebuilds an instance (e.g. because
// its settings changed), a fresh source rides the new PubSub instead
// of a closed one.
const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: instance.snapshot.refresh,
  refreshExplicit: instance.snapshot.refreshExplicit,
  refreshAccountUsage: instance.snapshot.refreshAccountUsage,
  consumeRateLimitResetCredit: instance.snapshot.consumeRateLimitResetCredit,
  streamChanges: instance.snapshot.streamChanges,
});

export const ProviderRegistryLive = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry;
    const config = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    // Aggregator PubSub — consumers (WS gateway, etc.) subscribe here for
    // coalesced updates across every instance.
    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    // Boot-only: hydrate `providersRef` from the on-disk per-instance
    // cache so the UI has something to render during the first refresh.
    // Instances added post-boot skip this path; their first entry in
    // `providersRef` comes from the reactive `syncLiveSources` pass
    // below.
    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackProviders = yield* loadProviders(bootSources);
    const fallbackByInstance = new Map<ProviderInstanceId, ServerProvider>();
    for (let index = 0; index < fallbackProviders.length; index++) {
      const provider = fallbackProviders[index];
      const source = bootSources[index];
      if (provider === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, provider);
    }

    const cachedProviders = yield* Effect.forEach(
      bootSources,
      (source) =>
        Effect.gen(function* () {
          // One cache file per configured instance. For the default
          // instance of a built-in kind the path equals `<kind>.json` —
          // identical to the legacy filename. We still require the cache
          // payload to carry matching instance id + driver kind; old
          // identity-less payloads are discarded and the awaited refresh
          // below repopulates the cache.
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackProvider = fallbackByInstance.get(source.instanceId);
          if (fallbackProvider === undefined) {
            return undefined;
          }
          return yield* readProviderStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedProvider) => {
              if (cachedProvider === undefined) {
                return Effect.void.pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              const correlation = {
                cachedProvider,
                fallbackProvider,
              } as const;
              if (!isCachedProviderCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedProvider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedProvider.driver ?? null,
                }).pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              return Effect.succeed(hydrateCachedProvider(correlation));
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(cachedProviders);
    const providerMutationSemaphore = yield* Semaphore.make(1);
    const maintenanceActionStatesRef = yield* Ref.make<
      ReadonlyMap<ProviderInstanceId, { readonly update?: ServerProviderUpdateState | undefined }>
    >(new Map());

    // Live-source registry — the dynamic counterpart to the boot-time
    // `bootSources`. Keyed by `instanceId`; the stored `ProviderInstance`
    // reference is used for identity equality so "no-op" reconciles
    // (settings unchanged) skip re-subscribing + re-probing.
    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    // Serialize `syncLiveSources` so a rapid burst of reconciles doesn't
    // interleave two passes clobbering each other's fiber bookkeeping.
    const syncSemaphore = yield* Semaphore.make(1);

    const getLiveSources: Effect.Effect<ReadonlyArray<ProviderSnapshotSource>> = Ref.get(
      liveSubsRef,
    ).pipe(Effect.map((map) => Array.from(map.values(), buildSnapshotSource)));

    const persistProvider = (provider: ServerProvider) =>
      Effect.gen(function* () {
        // Persist every instance — the file name is the instance id, so
        // multi-instance setups (e.g. `codex_personal`, `codex_work`) each
        // get their own cache. We resolve the path fresh so snapshots
        // produced by newly-added instances post-boot still land on disk
        // without the aggregator holding a stale `cachePathByInstance`
        // entry.
        const key = snapshotInstanceKey(provider);
        const filePath = yield* resolveProviderStatusCachePath({
          cacheDir: config.providerStatusCacheDir,
          instanceId: key,
        }).pipe(Effect.provideService(Path.Path, path));
        yield* writeProviderStatusCache({ filePath, provider }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.tapError(Effect.logError),
          Effect.ignore,
        );
      });

    const applyProviderUpdateState = Effect.fn("applyProviderUpdateState")(function* (
      provider: ServerProvider,
    ) {
      const maintenanceActionStates = yield* Ref.get(maintenanceActionStatesRef);
      const updateState = maintenanceActionStates.get(provider.instanceId)?.update;
      if (!updateState) {
        const { updateState: _updateState, ...providerWithoutUpdateState } = provider;
        return providerWithoutUpdateState;
      }
      return {
        ...provider,
        updateState,
      };
    });

    const upsertProvidersBase = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
      },
    ) {
      const nextProvidersWithUpdateState = yield* Effect.forEach(
        nextProviders,
        applyProviderUpdateState,
        {
          concurrency: "unbounded",
        },
      );
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set<ProviderInstanceId>();

          for (const provider of nextProvidersWithUpdateState) {
            const key = snapshotInstanceKey(provider);
            updatedKeys.add(key);
            mergedProviders.set(
              key,
              options?.replace === true
                ? provider
                : mergeProviderSnapshot(mergedProviders.get(key), provider),
            );
          }

          const providers = orderProviderSnapshots([...mergedProviders.values()]);
          const providersToPersist = providers.filter((provider) =>
            updatedKeys.has(snapshotInstanceKey(provider)),
          );
          return [[previousProviders, providers, providersToPersist] as const, providers];
        },
      );

      if (haveProvidersChanged(previousProviders, providers)) {
        if (options?.persist !== false) {
          yield* Effect.forEach(providersToPersist, persistProvider, {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (options?.publish !== false) {
          yield* PubSub.publish(changesPubSub, providers);
        }
      }

      return providers;
    });
    // Keep each cache write and publication ordered with its snapshot merge.
    // A delayed write from an older observation must not replace a newer one.
    const upsertProviders = (...args: Parameters<typeof upsertProvidersBase>) =>
      providerMutationSemaphore.withPermits(1)(upsertProvidersBase(...args));

    const syncProvider = Effect.fn("syncProvider")(function* (
      provider: ServerProvider,
      options?: {
        readonly publish?: boolean;
      },
    ) {
      return yield* upsertProviders([provider], options);
    });

    const updateProviderAccountRateLimitsBase = Effect.fn("updateProviderAccountRateLimits")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly limitId?: string;
        readonly limitName?: string;
        readonly reachedType?: string | null;
        readonly slot: "primary" | "secondary";
        readonly window: ServerProviderAccountRateLimitWindow;
        readonly checkedAt: string;
      }) {
        type RateLimitUpdateResult =
          | { readonly changed: false }
          | { readonly changed: true; readonly providers: ReadonlyArray<ServerProvider> };

        const result = yield* Ref.modify(
          providersRef,
          (previousProviders): readonly [RateLimitUpdateResult, ReadonlyArray<ServerProvider>] => {
            const provider = previousProviders.find(
              (candidate) => candidate.instanceId === input.instanceId,
            );
            if (provider === undefined) {
              // Event arrived for an instance the aggregator isn't tracking (e.g. a
              // race at boot). Drop it — the next event will land once it's registered.
              return [{ changed: false }, previousProviders];
            }
            const nextProvider = mergeProviderAccountRateLimitWindow(provider, input);
            if (Equal.equals(provider, nextProvider)) {
              return [{ changed: false }, previousProviders];
            }
            const nextProviders: ReadonlyArray<ServerProvider> = previousProviders.map(
              (candidate) => (candidate.instanceId === input.instanceId ? nextProvider : candidate),
            );
            return [{ changed: true, providers: nextProviders }, nextProviders];
          },
        );
        if (result.changed) {
          yield* PubSub.publish(changesPubSub, result.providers);
        }
      },
    );
    const updateProviderAccountRateLimits = (
      input: Parameters<typeof updateProviderAccountRateLimitsBase>[0],
    ) => providerMutationSemaphore.withPermits(1)(updateProviderAccountRateLimitsBase(input));

    const setProviderMaintenanceActionStateBase = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly action: "update";
        readonly state: ServerProviderUpdateState | null;
      }) {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const previousActions = previous.get(input.instanceId);
          const nextActions = { ...previousActions };
          if (input.state === null || input.state.status === "idle") {
            delete nextActions[input.action];
          } else {
            nextActions[input.action] = input.state;
          }

          const next = new Map(previous);
          if (Object.keys(nextActions).length === 0) {
            next.delete(input.instanceId);
          } else {
            next.set(input.instanceId, nextActions);
          }
          return next;
        });

        const existingProviders = yield* Ref.get(providersRef);
        const matchingProvider = existingProviders.find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        if (!matchingProvider) {
          return existingProviders;
        }

        const nextProvider = yield* applyProviderUpdateState(matchingProvider);
        return yield* upsertProvidersBase([nextProvider], {
          persist: false,
        });
      },
    );
    const setProviderMaintenanceActionState = (
      input: Parameters<typeof setProviderMaintenanceActionStateBase>[0],
    ) => providerMutationSemaphore.withPermits(1)(setProviderMaintenanceActionStateBase(input));

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (
      providerSource: ProviderSnapshotSource,
      explicit = false,
    ) {
      const refresh = explicit
        ? (providerSource.refreshExplicit ?? providerSource.refresh)
        : providerSource.refresh;
      return yield* refresh.pipe(
        Effect.flatMap((nextProvider) =>
          correlateSnapshotWithSource(providerSource, nextProvider).pipe(
            Effect.flatMap(syncProvider),
          ),
        ),
      );
    });

    const refreshAll = Effect.fn("refreshAll")(function* () {
      const sources = yield* getLiveSources;
      return yield* Effect.forEach(sources, (source) => refreshOneSource(source, true), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.andThen(Ref.get(providersRef)));
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      // Kind-scoped refreshes target the default instance for that driver.
      const defaultInstanceId = defaultInstanceIdForDriver(provider);
      const sources = yield* getLiveSources;
      const providerSource = sources.find(
        (candidate) => candidate.instanceId === defaultInstanceId,
      );
      if (!providerSource) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(providerSource, true);
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const sources = yield* getLiveSources;
      const providerSource = sources.find((candidate) => candidate.instanceId === instanceId);
      if (!providerSource) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(providerSource, true);
    });

    const refreshInstanceAccountUsage = Effect.fn("refreshInstanceAccountUsage")(function* (
      instanceId: ProviderInstanceId,
      options?: { readonly force?: boolean },
    ) {
      const sources = yield* getLiveSources;
      const providerSource = sources.find((candidate) => candidate.instanceId === instanceId);
      if (!providerSource?.refreshAccountUsage) {
        return yield* Ref.get(providersRef);
      }
      return yield* providerSource
        .refreshAccountUsage(options)
        .pipe(
          Effect.flatMap((nextProvider) =>
            correlateSnapshotWithSource(providerSource, nextProvider).pipe(
              Effect.flatMap(syncProvider),
            ),
          ),
        );
    });

    const consumeInstanceRateLimitResetCredit = Effect.fn("consumeInstanceRateLimitResetCredit")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly attemptId: string;
        readonly creditId?: string;
      }) {
        const sources = yield* getLiveSources;
        const providerSource = sources.find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        if (!providerSource?.consumeRateLimitResetCredit) {
          // Unknown instance and no-reset-capability are the same answer to the
          // caller: nothing here can be redeemed. Fail rather than silently
          // returning a "nothing happened" outcome, so the operator is never
          // told a reset was attempted when none was.
          return yield* Effect.fail(
            new ServerProviderRateLimitResetCreditError({
              instanceId: input.instanceId,
              reason: "This provider does not support redeemable usage limit resets.",
            }),
          );
        }

        const result = yield* providerSource.consumeRateLimitResetCredit({
          attemptId: input.attemptId,
          ...(input.creditId !== undefined ? { creditId: input.creditId } : {}),
        });
        // Publish the post-redemption snapshot through the same correlation path
        // as a usage refresh so every subscriber sees the new balance. A publish
        // failure must not turn a completed redemption into a reported failure.
        const providers = yield* correlateSnapshotWithSource(providerSource, result.snapshot).pipe(
          Effect.flatMap(syncProvider),
          Effect.catchCause(() => Ref.get(providersRef)),
        );
        return { outcome: result.outcome, providers };
      },
    );

    const getProviderMaintenanceCapabilitiesForInstance = Effect.fn(
      "getProviderMaintenanceCapabilitiesForInstance",
    )(function* (instanceId: ProviderInstanceId, provider: ProviderDriverKind) {
      const instance = Array.from((yield* Ref.get(liveSubsRef)).values()).find(
        (candidate) => candidate.instanceId === instanceId,
      );
      return (
        instance?.snapshot.maintenanceCapabilities ??
        makeManualProviderMaintenanceCapabilities(provider)
      );
    });

    /**
     * Diff the aggregator's live-source set against the current
     * `ProviderInstanceRegistry` and:
     *   - subscribe to each newly-added or rebuilt instance's
     *     `streamChanges` (so periodic + enrichment refreshes land in
     *     `providersRef`);
     *   - force-refresh each newly-added/rebuilt instance and feed the
     *     result directly into `providersRef`, bypassing the PubSub
     *     attachment race that otherwise drops the initial probe;
     *   - prune `providersRef` of instances that no longer exist.
     *
     * Initial refreshes are awaited with bounded parallelism rather than
     * forked, so
     * callers (layer build; `streamChanges` watcher) see fully-probed
     * state on return. This matters for layer build in particular:
     * consumers reading `getProviders` immediately after layer build
     * expect the probe to have already landed.
     *
     * Per-instance subscription fibers are not tracked explicitly. When
     * a rebuilt instance's old child scope closes, its PubSub shuts
     * down and our `Stream.runForEach` fiber exits naturally.
     */
    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        // Carry over subscriptions for instances whose identity is
        // unchanged (reconcile treated them as no-op). Instances that
        // disappeared, or were rebuilt with a different reference,
        // fall through to the "newly-added" branch below.
        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        // Collect new/rebuilt instances in `nextByInstance` insertion
        // order (which preserves settings-author order).
        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        // Fork long-lived subscriptions to each new/rebuilt instance's
        // change stream BEFORE kicking off refreshes. ProviderRegistry is the
        // sole owner of production initial-refresh admission; managed Codex
        // and Claude snapshots intentionally disable their old independent
        // startup fibers so this global bound cannot be bypassed. Any driver
        // that still runs its own background startup probe must still land its
        // PubSub publish in an active subscriber or the result is dropped.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          yield* Stream.runForEach(source.streamChanges, (provider) =>
            correlateSnapshotWithSource(source, provider).pipe(Effect.flatMap(syncProvider)),
          ).pipe(Effect.forkScoped);
        }

        // Force-refresh every new/rebuilt instance with a small global
        // concurrency bound and wait for them all to complete. The refresh's
        // result is piped directly into `syncProvider`, so `providersRef` is
        // populated deterministically by the time this block returns —
        // regardless of PubSub subscription timing. Failures are logged and
        // swallowed so one bad driver can't wedge the whole registry.
        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) =>
            refreshOneSource(buildSnapshotSource(instance)).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: INITIAL_PROVIDER_REFRESH_CONCURRENCY, discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        // Drop aggregator state for instances that have disappeared —
        // otherwise the UI would keep rendering ghosts.
        yield* providerMutationSemaphore.withPermits(1)(
          Effect.gen(function* () {
            const [previousProviders, providers] = yield* Ref.modify(
              providersRef,
              (previousProviders) => {
                const providers = orderProviderSnapshots(
                  previousProviders.filter((provider) =>
                    knownInstanceIds.has(snapshotInstanceKey(provider)),
                  ),
                );
                return [[previousProviders, providers] as const, providers];
              },
            );
            if (haveProvidersChanged(previousProviders, providers)) {
              yield* PubSub.publish(changesPubSub, providers);
            }
          }),
        );
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
    );

    // Seed `providersRef` with the boot-time fallback snapshots so
    // consumers calling `getProviders` immediately after layer build see
    // a populated list — even before the first `syncLiveSources` refresh
    // resolves. Cached snapshots (already in `providersRef`) merge with
    // these via `upsertProviders` so on-disk state wins where present
    // and pending fallbacks fill the gaps.
    yield* upsertProviders(fallbackProviders, { publish: false });
    // Subscribe to registry mutations BEFORE running the initial sync.
    // `subscribeChanges` acquires the dequeue synchronously in this
    // fibre; the subscription is active the instant this `yield*`
    // returns. Forking the consumer loop later cannot lose a publish
    // because no publish can reach a not-yet-subscribed dequeue.
    //
    // (Contrast with the pre-fix code that did
    // `Stream.runForEach(instanceRegistry.streamChanges, …).pipe(Effect.forkScoped)`.
    // `Stream.fromPubSub` defers `PubSub.subscribe` to stream start,
    // and `forkScoped` only schedules the fibre — so a reconcile that
    // published between "fibre scheduled" and "fibre starts running"
    // was dropped, which made any settings change that replaced an
    // instance never propagate to the aggregator's `providersRef`.)
    // Subscribe to registry mutations BEFORE running the initial sync.
    // `subscribeChanges` acquires the `PubSub.Subscription` synchronously
    // in this fibre; the subscription is registered with the PubSub the
    // instant this `yield*` returns, so any subsequent publish is
    // buffered in the subscription regardless of when the consumer
    // fibre below actually starts running.
    //
    // (Contrast with the pre-fix code that did
    // `Stream.runForEach(instanceRegistry.streamChanges, …).pipe(Effect.forkScoped)`.
    // `instanceRegistry.streamChanges` is `Stream.fromPubSub(changes)`,
    // which defers `PubSub.subscribe` to stream start. `forkScoped` only
    // schedules the consumer fibre — so a reconcile that published
    // between "fibre scheduled" and "fibre starts running + subscribes"
    // was dropped, which made any settings change that replaced an
    // instance never propagate to the aggregator's `providersRef`.)
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    // Initial sync: subscribe + kick off refreshes for every instance
    // present at boot. Run synchronously so consumers pulling immediately
    // after the layer build see the correct aggregator state.
    yield* syncLiveSources;
    // React to registry mutations — instance added / removed / rebuilt.
    // `Stream.fromSubscription` builds a stream over the pre-acquired
    // subscription rather than subscribing on stream start, which is
    // what closes the race.
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(providersRef);
    });

    return {
      getProviders: Ref.get(providersRef),
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshInstanceAccountUsage: (
        instanceId: ProviderInstanceId,
        options?: { readonly force?: boolean },
      ) =>
        refreshInstanceAccountUsage(instanceId, options).pipe(
          Effect.catchCause(recoverRefreshFailure),
        ),
      consumeInstanceRateLimitResetCredit,
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState,
      updateProviderAccountRateLimits,
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
    } satisfies ProviderRegistryShape;
  }),
);
