import { ProviderDriverKind, type UsageStatsAccountingDayEntry } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  estimateRecordedUsage,
  formatUsageEstimate,
  parseUsageRate,
  parseUsageRates,
} from "./usageRateEstimate";

const counted: UsageStatsAccountingDayEntry = {
  day: "2026-12-01",
  provider: ProviderDriverKind.make("codex"),
  model: "fixture-model",
  role: "primary",
  inputTokens: 1_000_000,
  cachedInputTokens: 600_000,
  cacheWriteInputTokens: 100_000,
  cacheWrite1hInputTokens: 100_000,
  outputTokens: 200_000,
  reasoningOutputTokens: 20_000,
  reportedCostMicrousd: "8000000",
};
const rates = parseUsageRates({ input: "2", cacheRead: "0.2", cacheWrite: "3", output: "10" })!;

describe("usageRateEstimate", () => {
  it("requires an explicit bounded decimal for every rate", () => {
    for (const rate of ["", "-1", "1e3", "Infinity", "NaN", "1.2345678", "1000000.01"]) {
      expect(parseUsageRate(rate)).toBeNull();
    }
    expect(parseUsageRate("0")).toBe(0n);
    expect(parseUsageRate("0.000001")).toBe(1n);
    expect(parseUsageRate("1000000")).toBe(1_000_000_000_000n);
    expect(parseUsageRates({ input: "1", cacheRead: "", cacheWrite: "0", output: "0" })).toBeNull();
  });

  it("prices only recorded tokens at the supplied rates and nets write costs against reads", () => {
    const estimate = estimateRecordedUsage(
      [
        counted,
        { ...counted, model: "unknown" },
        {
          ...counted,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          cacheWrite1hInputTokens: 0,
        },
      ],
      rates,
    );
    expect(estimate.pricedInputTokens).toBe(1_000_000n);
    expect(estimate.pricedOutputTokens).toBe(200_000n);
    expect(estimate.daysWithoutRecordedOutput).toBe(0);
    expect(estimate.pricedRows).toBe(1);
    expect(estimate.excludedRows).toBe(2);
    expect(formatUsageEstimate(estimate.apiEquivalent)).toBe("$3.02");
    expect(formatUsageEstimate(estimate.netCacheSavings)).toBe("$0.98");
  });

  it("estimates the recorded input for resumed Claude work without a settled output count", () => {
    const estimate = estimateRecordedUsage(
      [
        {
          ...counted,
          provider: ProviderDriverKind.make("claudeAgent"),
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
      ],
      rates,
    );
    expect(estimate.pricedInputTokens).toBe(1_000_000n);
    expect(estimate.pricedOutputTokens).toBe(0n);
    expect(estimate.daysWithoutRecordedOutput).toBe(1);
    expect(formatUsageEstimate(estimate.apiEquivalent)).toBe("$1.02");
    expect(formatUsageEstimate(estimate.netCacheSavings)).toBe("$0.98");
  });

  it("retains negative savings and small nonzero estimates", () => {
    const estimate = estimateRecordedUsage(
      [{ ...counted, inputTokens: 100_000, cachedInputTokens: 0 }],
      rates,
    );
    expect(formatUsageEstimate(estimate.netCacheSavings)).toBe("−$0.10");
    expect(formatUsageEstimate(1n)).toBe("<$0.000001");
    expect(formatUsageEstimate(1_999_999n, "truncate")).toBe("$0.000001");
    expect(formatUsageEstimate(0n)).toBe("$0.00");
  });
});
