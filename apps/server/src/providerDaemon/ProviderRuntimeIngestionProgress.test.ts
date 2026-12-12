import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PROVIDER_RUNTIME_INGESTION_STALL_MS,
  readProviderRuntimeIngestionCursor,
  readProviderRuntimeIngestionProgress,
  recordProviderRuntimeIngestionCursor,
  recordProviderRuntimeIngestionGapSuspected,
  recordProviderRuntimeIngestionRecovery,
  recordProviderRuntimeIngestionRetry,
  resetProviderRuntimeIngestionCursorForTest,
} from "./ProviderRuntimeIngestionProgress.ts";

describe("ProviderRuntimeIngestionProgress", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance"] });
    resetProviderRuntimeIngestionCursorForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetProviderRuntimeIngestionCursorForTest();
  });

  it("keeps a finite non-negative monotonic processed cursor", () => {
    recordProviderRuntimeIngestionCursor(42.9);
    recordProviderRuntimeIngestionCursor(12);
    recordProviderRuntimeIngestionCursor(-1);
    recordProviderRuntimeIngestionCursor(Number.NaN);
    recordProviderRuntimeIngestionCursor(Number.POSITIVE_INFINITY);

    expect(readProviderRuntimeIngestionCursor()).toBe(42);
  });

  it("detects a stalled backlog without any new events or ingest callbacks", () => {
    expect(
      readProviderRuntimeIngestionProgress({ cursor: 0, lag: 2, newestEventAgeMs: null }),
    ).toMatchObject({ state: "lagging", pendingWithoutProgressMs: 0 });

    vi.advanceTimersByTime(PROVIDER_RUNTIME_INGESTION_STALL_MS);
    expect(
      readProviderRuntimeIngestionProgress({ cursor: 0, lag: 2, newestEventAgeMs: null }),
    ).toMatchObject({
      state: "stalled",
      pendingWithoutProgressMs: PROVIDER_RUNTIME_INGESTION_STALL_MS,
    });

    recordProviderRuntimeIngestionCursor(1);
    expect(
      readProviderRuntimeIngestionProgress({
        cursor: 1,
        lag: 1,
        newestEventAgeMs: PROVIDER_RUNTIME_INGESTION_STALL_MS,
      }),
    ).toMatchObject({ state: "lagging", pendingWithoutProgressMs: 0 });
  });

  it("distinguishes idle time, a new backlog, and an old backlog on the first observation", () => {
    vi.advanceTimersByTime(PROVIDER_RUNTIME_INGESTION_STALL_MS);
    expect(
      readProviderRuntimeIngestionProgress({ cursor: 0, lag: 0, newestEventAgeMs: null }),
    ).toMatchObject({ state: "caught-up", pendingWithoutProgressMs: null });
    expect(
      readProviderRuntimeIngestionProgress({ cursor: 0, lag: 1, newestEventAgeMs: 500 }),
    ).toMatchObject({ state: "lagging", pendingWithoutProgressMs: 500 });
    expect(
      readProviderRuntimeIngestionProgress({ cursor: 0, lag: null, newestEventAgeMs: null }),
    ).toMatchObject({ state: "unavailable", pendingWithoutProgressMs: null });
    expect(
      readProviderRuntimeIngestionProgress({
        cursor: 0,
        lag: 1,
        newestEventAgeMs: PROVIDER_RUNTIME_INGESTION_STALL_MS,
      }),
    ).toMatchObject({
      state: "stalled",
      pendingWithoutProgressMs: PROVIDER_RUNTIME_INGESTION_STALL_MS,
    });
    expect(
      readProviderRuntimeIngestionProgress({ cursor: 0, lag: 2, newestEventAgeMs: 0 }),
    ).toMatchObject({
      state: "stalled",
      pendingWithoutProgressMs: PROVIDER_RUNTIME_INGESTION_STALL_MS,
    });
  });

  it("keeps retries, suspected gaps and recovery outcomes independent of cursor progress", () => {
    recordProviderRuntimeIngestionRetry();
    recordProviderRuntimeIngestionRetry();
    recordProviderRuntimeIngestionGapSuspected();
    recordProviderRuntimeIngestionRecovery("inconclusive");
    recordProviderRuntimeIngestionRecovery("succeeded");
    recordProviderRuntimeIngestionCursor(3);

    expect(
      readProviderRuntimeIngestionProgress({ cursor: 3, lag: 0, newestEventAgeMs: null }),
    ).toEqual({
      state: "caught-up",
      pendingWithoutProgressMs: null,
      retryCount: 2,
      suspectedGapCount: 1,
      successfulRecoveryCount: 1,
      inconclusiveRecoveryCount: 1,
    });
    expect(
      readProviderRuntimeIngestionProgress({ cursor: 3, lag: null, newestEventAgeMs: null }),
    ).toMatchObject({ state: "unavailable", retryCount: 2 });
  });
});
