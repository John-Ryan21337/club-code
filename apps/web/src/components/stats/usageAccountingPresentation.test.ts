import { ProviderDriverKind, type UsageStatsAccountingDayEntry } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  buildUsageAccountingView,
  formatRecordedCacheReuse,
  getRecordedTokenComposition,
} from "./usageAccountingPresentation";

const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const row: UsageStatsAccountingDayEntry = {
  day: "2026-11-01",
  provider: CODEX,
  model: "fixture-model",
  role: "primary",
  inputTokens: 200,
  cachedInputTokens: 90,
  cacheWriteInputTokens: 20,
  outputTokens: 60,
  reasoningOutputTokens: 30,
};

describe("buildUsageAccountingView", () => {
  it("groups exact provider and model names only within the selected role and period", () => {
    const rows: UsageStatsAccountingDayEntry[] = [
      row,
      { ...row, day: "2026-10-31" },
      { ...row, provider: CLAUDE },
      { ...row, role: "child" },
      { ...row, day: "2026-10-26" },
      { ...row, day: "2026-10-25" },
      { ...row, day: "2026-11-02" },
    ];
    const view = buildUsageAccountingView(rows, "2026-11-01", 7, "primary");
    expect(view.daily.map(({ day }) => day)).toEqual([
      "2026-10-26",
      "2026-10-27",
      "2026-10-28",
      "2026-10-29",
      "2026-10-30",
      "2026-10-31",
      "2026-11-01",
    ]);
    expect(view.daily[1]?.counts).toBeNull();
    expect(view.daily.at(-1)?.counts?.outputTokens).toBe(120n);
    expect(view.models.map(({ provider, counts }) => [provider, counts.outputTokens])).toEqual([
      [CODEX, 180n],
      [CLAUDE, 60n],
    ]);
    expect(buildUsageAccountingView(rows, "2026-11-01", 7, "child").models).toHaveLength(1);
  });

  it("treats cache and reasoning counters as subsets and distinguishes zero input", () => {
    const view = buildUsageAccountingView([row], row.day, 7, row.role);
    const detail = getRecordedTokenComposition(view.models[0]!.counts);
    expect(detail.uncachedInputTokens).toBe(90n);
    expect(detail.outputTokens).toBe(60n);
    expect(detail.reasoningOutputTokens).toBe(30n);
    expect(formatRecordedCacheReuse(detail)).toBe("45.0%");
    expect(formatRecordedCacheReuse({ ...detail, cachedInputTokens: 0n })).toBe("0%");
    expect(
      formatRecordedCacheReuse({ ...detail, inputTokens: 0n, cachedInputTokens: 0n }),
    ).toBeNull();
  });
});
