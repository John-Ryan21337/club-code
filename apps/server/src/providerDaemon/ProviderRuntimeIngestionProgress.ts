/**
 * Process-local progress for the provider-daemon -> backend ingestion lane.
 * The live cursor advances after ingestion and does not wait for the next
 * durable checkpoint. The counters contain no event or session data.
 */
export const PROVIDER_RUNTIME_INGESTION_STALL_MS = 15_000;

let latestProcessedCursor = 0;
let lastProgressAt = performance.now();
let backlog: { readonly cursor: number; readonly observedAt: number } | undefined;
let retryCount = 0;
let suspectedGapCount = 0;
let successfulRecoveryCount = 0;
let inconclusiveRecoveryCount = 0;

export function recordProviderRuntimeIngestionCursor(cursor: number): void {
  if (!Number.isFinite(cursor)) return;
  const nextCursor = Math.trunc(cursor);
  if (nextCursor <= latestProcessedCursor) return;
  latestProcessedCursor = nextCursor;
  lastProgressAt = performance.now();
}

export function readProviderRuntimeIngestionCursor(): number {
  return latestProcessedCursor;
}

export function recordProviderRuntimeIngestionRetry(): void {
  retryCount++;
}

export function recordProviderRuntimeIngestionGapSuspected(): void {
  suspectedGapCount++;
}

export function recordProviderRuntimeIngestionRecovery(
  outcome: "succeeded" | "inconclusive",
): void {
  if (outcome === "succeeded") {
    successfulRecoveryCount++;
  } else {
    inconclusiveRecoveryCount++;
  }
}

export function readProviderRuntimeIngestionProgress(input: {
  readonly cursor: number;
  // Null means the daemon head was unavailable for this read.
  readonly lag: number | null;
  readonly newestEventAgeMs: number | null;
}) {
  const counters = {
    retryCount,
    suspectedGapCount,
    successfulRecoveryCount,
    inconclusiveRecoveryCount,
  };

  if (input.lag === null) {
    backlog = undefined;
    return { ...counters, state: "unavailable", pendingWithoutProgressMs: null } as const;
  }
  if (input.lag === 0) {
    backlog = undefined;
    return { ...counters, state: "caught-up", pendingWithoutProgressMs: null } as const;
  }

  const now = performance.now();
  // A queued head and a stationary cursor give a lower bound on time without
  // progress. Repeated reads also detect stalls while fresh events are arriving.
  const inferredAge = Math.max(0, Math.min(input.newestEventAgeMs ?? 0, now - lastProgressAt));
  const pendingSince = now - inferredAge;
  if (backlog?.cursor !== input.cursor || pendingSince < backlog.observedAt) {
    backlog = { cursor: input.cursor, observedAt: pendingSince };
  }
  const pendingWithoutProgressMs = Math.floor(now - backlog.observedAt);
  return {
    ...counters,
    state: pendingWithoutProgressMs >= PROVIDER_RUNTIME_INGESTION_STALL_MS ? "stalled" : "lagging",
    pendingWithoutProgressMs,
  } as const;
}

/** Test-only reset. Production ingestion progress must remain monotonic. */
export function resetProviderRuntimeIngestionCursorForTest(): void {
  latestProcessedCursor = 0;
  lastProgressAt = performance.now();
  backlog = undefined;
  retryCount = 0;
  suspectedGapCount = 0;
  successfulRecoveryCount = 0;
  inconclusiveRecoveryCount = 0;
}
