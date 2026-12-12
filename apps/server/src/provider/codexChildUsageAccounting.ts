import { randomUUID } from "node:crypto";
import type { UsageAccountingModel, UsageAccountingSnapshot } from "@cafecode/contracts";

/** Native identities never leave this bounded, exact-runtime accounting owner. */
export const CODEX_CHILD_USAGE_LIMIT = 4_096;
export const CODEX_CHILD_USAGE_ANCESTRY_LIMIT = 32;
export const CODEX_USAGE_ACCOUNTING_METHOD = "cafecode/usageAccounting";
const MODEL_LIMIT = 64;
const UNKNOWN_MODEL = "unknown";
const fields = [
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
] as const;
type Counts = Omit<UsageAccountingModel, "model">;
type DisjointCounts = readonly [number, number, number, number, number];
const ZERO_COUNTS: DisjointCounts = [0, 0, 0, 0, 0];
type Counter = {
  model: string;
  baseline?: DisjointCounts;
  anchorNext: boolean;
  blocked: boolean;
  scopeId?: string;
  revision: number;
  totals: Map<string, UsageAccountingModel>;
};
type Entry = Counter & { parent: string; owner?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function identity(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    value.trim() === value &&
    !/\p{Cc}/u.test(value)
    ? value
    : undefined;
}

function modelName(value: unknown): string {
  return typeof value === "string" &&
    value.length <= 256 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._[\]-]*$/.test(value)
    ? value
    : UNKNOWN_MODEL;
}

/** Copy only the small ancestry/model attestation, never a native transcript. */
export function codexChildUsageMetadata(thread: unknown):
  | {
      readonly id: string;
      readonly parentThreadId: string;
      readonly model: string;
    }
  | undefined {
  const row = record(thread);
  const id = identity(row?.id);
  const parent = identity(row?.parentThreadId);
  const source = record(record(record(row?.source)?.subAgent)?.thread_spawn);
  if (!id || !parent || id === parent || source?.parent_thread_id !== parent) return undefined;
  return { id, parentThreadId: parent, model: modelName(row?.model) };
}
export type CodexChildUsageMetadata = NonNullable<ReturnType<typeof codexChildUsageMetadata>>;

export function readCodexUsageCounters(value: unknown): DisjointCounts | undefined {
  const row = record(value);
  if (!row) return undefined;
  const values = fields.map((field) =>
    field === "cacheWriteInputTokens" && row[field] === undefined ? 0 : row[field],
  );
  if (
    !values.every((count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
  )
    return undefined;
  const [input, cached, write, output, reasoning] = values as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (cached > input - write || reasoning > output || !Number.isSafeInteger(input + output))
    return undefined;
  // Independent monotonic categories prevent a later cache/output correction
  // from reclassifying already settled spend. `totalTokens` is intentionally
  // ignored: native context-full recovery can synthesize that estimate.
  return [input - cached - write, cached, write, output - reasoning, reasoning];
}

export function codexUsageCounterDelta(
  current: DisjointCounts,
  previous: DisjointCounts = ZERO_COUNTS,
): DisjointCounts {
  return [
    current[0] - previous[0],
    current[1] - previous[1],
    current[2] - previous[2],
    current[3] - previous[3],
    current[4] - previous[4],
  ];
}

function isSyntheticContextFullUsage(value: unknown, counters: DisjointCounts): boolean {
  // In Codex 0.177.3, TokenUsageInfo::fill_to_context_window zeros all
  // component counters and puts only an occupancy estimate in totalTokens.
  const totalTokens = record(value)?.totalTokens;
  return (
    typeof totalTokens === "number" && totalTokens > 0 && counters.every((value) => value === 0)
  );
}

function makeCounter(model: string): Counter {
  return { model, anchorNext: false, blocked: false, revision: 0, totals: new Map() };
}

function updateCounterModel(counter: Counter, model: string): void {
  if (model === counter.model) return;
  counter.model = model;
  counter.anchorNext = true;
}

function fromDisjoint(values: DisjointCounts): Counts | undefined {
  const [fresh, cached, write, generated, reasoning] = values;
  const inputTokens = fresh + cached + write;
  const outputTokens = generated + reasoning;
  if (
    !Number.isSafeInteger(inputTokens) ||
    !Number.isSafeInteger(outputTokens) ||
    !Number.isSafeInteger(inputTokens + outputTokens)
  )
    return undefined;
  return {
    inputTokens,
    cachedInputTokens: cached,
    cacheWriteInputTokens: write,
    outputTokens,
    reasoningOutputTokens: reasoning,
  };
}

function publish(
  counter: Counter,
  counters: DisjointCounts,
  model: string,
  delta: Counts,
  role: "primary" | "child",
): UsageAccountingSnapshot | undefined {
  if (
    (!counter.totals.has(model) && counter.totals.size >= MODEL_LIMIT) ||
    counter.revision >= Number.MAX_SAFE_INTEGER
  ) {
    counter.blocked = true;
    return undefined;
  }
  const previous = counter.totals.get(model);
  const next = { model, ...delta };
  for (const field of fields) next[field] = (previous?.[field] ?? 0) + delta[field];
  // The epoch's accepted deltas are a subset of a valid monotonic native
  // total, and the caller checks the runtime's aggregate safe capacity.
  counter.totals.set(model, next);
  counter.baseline = counters;
  counter.scopeId ??= randomUUID();
  counter.revision += 1;
  return {
    scopeId: counter.scopeId,
    revision: counter.revision,
    role,
    models: Array.from(counter.totals.values()),
    completeness: "partial",
  };
}

/**
 * Primary usage starts from known zero only for a fresh native thread. A
 * resume or verified rewind owns a new epoch and anchors its first reading.
 * An ambiguous regression never establishes a new epoch by itself.
 */
export function makeCodexPrimaryUsageAccounting() {
  let root: string | undefined;
  let counter = makeCounter(UNKNOWN_MODEL);
  let configuredModel = UNKNOWN_MODEL;
  let reroute: { turnId: string; model: string } | undefined;
  let awaitTurnStart = false;
  let currentTurnId: string | undefined;
  const recentTurns = new Set<string>();

  return {
    bind(rootId: string, model: string, fresh: boolean, activeTurnId?: string): void {
      if (root !== undefined) return;
      root = identity(rootId);
      configuredModel = modelName(model);
      counter = makeCounter(configuredModel);
      if (fresh) counter.baseline = ZERO_COUNTS;
      currentTurnId = identity(activeTurnId);
      if (currentTurnId) recentTurns.add(currentTurnId);
    },
    resetAfterRewind(rootId: string, model: unknown): void {
      if (root === undefined || rootId !== root) return;
      if (model !== undefined && model !== null) configuredModel = modelName(model);
      counter = makeCounter(configuredModel);
      reroute = undefined;
      awaitTurnStart = true;
      currentTurnId = undefined;
    },
    observe(method: string, payload: unknown): UsageAccountingSnapshot | undefined {
      if (
        root === undefined ||
        (method !== "thread/tokenUsage/updated" &&
          method !== "thread/settings/updated" &&
          method !== "model/rerouted" &&
          method !== "turn/started")
      )
        return undefined;
      const row = record(payload);
      if (row?.threadId !== root) return undefined;
      if (method === "thread/settings/updated") {
        configuredModel = modelName(record(row?.threadSettings)?.model);
        return undefined;
      }
      if (method === "turn/started") {
        const turnId = identity(record(row?.turn)?.id);
        if (!turnId || recentTurns.has(turnId)) return undefined;
        recentTurns.add(turnId);
        if (recentTurns.size > 128) recentTurns.delete(recentTurns.values().next().value!);
        currentTurnId = turnId;
        awaitTurnStart = false;
        return undefined;
      }
      const turnId = identity(row?.turnId);
      if (!turnId || awaitTurnStart || (currentTurnId !== undefined && turnId !== currentTurnId)) {
        return undefined;
      }
      if (method === "model/rerouted") {
        reroute = { turnId, model: modelName(row?.toModel) };
        return undefined;
      }
      if (counter.blocked) return undefined;
      const usage = record(row?.tokenUsage);
      const counters = readCodexUsageCounters(usage?.total);
      if (!counters) {
        counter.blocked = true;
        return undefined;
      }
      if (
        isSyntheticContextFullUsage(usage?.total, counters) &&
        (counter.baseline === undefined || counter.baseline.every((value) => value === 0))
      ) {
        return undefined;
      }
      updateCounterModel(counter, reroute?.turnId === turnId ? reroute.model : configuredModel);
      if (counter.baseline === undefined) {
        counter.baseline = counters;
        counter.anchorNext = false;
        return undefined;
      }
      const change = codexUsageCounterDelta(counters, counter.baseline);
      if (change.some((value) => value < 0)) {
        counter.blocked = true;
        return undefined;
      }
      const delta = fromDisjoint(change);
      if (!delta) {
        counter.blocked = true;
        return undefined;
      }
      if (delta.inputTokens === 0 && delta.outputTokens === 0) return undefined;
      const last = counter.anchorNext ? readCodexUsageCounters(usage?.last) : undefined;
      const model =
        counter.anchorNext && (!last || change.some((value, i) => value !== last[i]))
          ? UNKNOWN_MODEL
          : counter.model;
      counter.anchorNext = false;
      return publish(counter, counters, model, delta, "primary");
    },
  };
}

/**
 * Prospective child-only accounting.
 * First observation anchors history; it never charges a resumed/forked total.
 * New runtime => new owner and baselines. Backend replay => same UUID/revision,
 * atomically deduplicated by the existing durable UsageStats ledger.
 */
export function makeCodexChildUsageAccounting() {
  const entries = new Map<string, Entry>();
  let root: string | undefined;
  let rootChanged = false;
  let runtimeProcessedTokens = 0;

  const bindRoot = (candidate: string | undefined): candidate is string => {
    if (!identity(candidate) || rootChanged) return false;
    if (root === undefined) root = candidate;
    if (root !== candidate) {
      rootChanged = true;
      return false;
    }
    return true;
  };

  const observeMetadata = (metadata: CodexChildUsageMetadata, rootId: string | undefined): void => {
    if (!bindRoot(rootId) || metadata.id === rootId) return;
    const existing = entries.get(metadata.id);
    if (existing) {
      // A rename/metadata replay cannot reset numeric history or change owner.
      // Model updates have their separate ordered native settings/reroute path.
      if (existing.parent !== metadata.parentThreadId) existing.blocked = true;
      return;
    }
    if (entries.size >= CODEX_CHILD_USAGE_LIMIT) return;
    entries.set(metadata.id, {
      parent: metadata.parentThreadId,
      ...makeCounter(metadata.model),
    });
  };

  const owned = (id: string, rootId: string, routes: ReadonlyMap<string, string>): boolean => {
    const seen = new Set<string>();
    let current = id;
    for (let depth = 0; depth < CODEX_CHILD_USAGE_ANCESTRY_LIMIT; depth += 1) {
      if (current === rootId) return true;
      if (seen.has(current) || !routes.has(current)) return false;
      seen.add(current);
      const entry = entries.get(current);
      if (!entry || entry.blocked) return false;
      current = entry.parent;
    }
    return current === rootId;
  };

  return {
    observeMetadata,
    observe(input: {
      readonly rootId: string | undefined;
      readonly routes: ReadonlyMap<string, string>;
      readonly method: string;
      readonly payload: unknown;
    }): UsageAccountingSnapshot | undefined {
      // This observer sits beside the native hot stream. Ordinary text/tool
      // deltas must not allocate ancestry sets or scan model counters.
      if (
        input.method !== "thread/started" &&
        input.method !== "thread/tokenUsage/updated" &&
        input.method !== "thread/settings/updated" &&
        input.method !== "model/rerouted"
      )
        return undefined;
      if (!bindRoot(input.rootId)) return undefined;
      const payload = record(input.payload);
      if (input.method === "thread/started") {
        const metadata = codexChildUsageMetadata(payload?.thread);
        if (metadata) observeMetadata(metadata, input.rootId);
        return undefined;
      }
      const id = identity(payload?.threadId);
      if (!id || id === input.rootId || !owned(id, input.rootId, input.routes)) return undefined;
      const entry = entries.get(id)!;
      const owner = input.routes.get(id)!;
      if (entry.owner !== undefined && entry.owner !== owner) {
        entry.blocked = true;
        return undefined;
      }
      entry.owner = owner;
      if (input.method === "thread/settings/updated" || input.method === "model/rerouted") {
        const next = modelName(
          input.method === "model/rerouted"
            ? payload?.toModel
            : record(payload?.threadSettings)?.model,
        );
        updateCounterModel(entry, next);
        return undefined;
      }
      if (input.method !== "thread/tokenUsage/updated") return undefined;
      const rawTotal = record(payload?.tokenUsage)?.total;
      const counters = readCodexUsageCounters(rawTotal);
      if (!counters) {
        entry.blocked = true;
        return undefined;
      }
      if (entry.baseline === undefined) {
        if (isSyntheticContextFullUsage(rawTotal, counters)) return undefined;
        entry.baseline = counters;
        entry.anchorNext = false;
        return undefined;
      }
      if (counters.some((value, i) => value < entry.baseline![i]!)) {
        // Cannot distinguish a reset from late old snapshots. Never lower a
        // watermark or guess a new epoch and risk billing the same bytes twice.
        entry.blocked = true;
        return undefined;
      }
      if (entry.anchorNext) {
        entry.baseline = counters;
        entry.anchorNext = false;
        return undefined;
      }
      const delta = fromDisjoint(codexUsageCounterDelta(counters, entry.baseline));
      if (!delta) {
        entry.blocked = true;
        return undefined;
      }
      if (delta.inputTokens === 0 && delta.outputTokens === 0) return undefined;
      const nextRuntimeProcessed = runtimeProcessedTokens + delta.inputTokens + delta.outputTokens;
      if (!Number.isSafeInteger(nextRuntimeProcessed)) {
        entry.blocked = true;
        return undefined;
      }
      const snapshot = publish(entry, counters, entry.model, delta, "child");
      if (snapshot) runtimeProcessedTokens = nextRuntimeProcessed;
      return snapshot;
    },
  };
}
