import "../../index.css";

import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { UsageStatsPanel } from "./UsageStatsPanel";

const usageHarness = vi.hoisted(() => {
  let detail: unknown;
  let snapshot: unknown;
  const updateSettings = vi.fn();
  const getUsageStats = vi.fn(async () => detail);
  const subscribeUsageStats = vi.fn((nextListener: (event: unknown) => void) => {
    nextListener(snapshot);
    return () => undefined;
  });

  return {
    updateSettings,
    getUsageStats,
    subscribeUsageStats,
    reset(nextDetail: unknown, nextSnapshot: unknown) {
      detail = nextDetail;
      snapshot = nextSnapshot;
      updateSettings.mockReset();
      getUsageStats.mockClear();
      subscribeUsageStats.mockClear();
    },
  };
});

vi.mock("../../environments/runtime", () => ({
  getPrimaryEnvironmentConnection: () => ({
    client: {
      server: {
        getUsageStats: usageHarness.getUsageStats,
        subscribeUsageStats: usageHarness.subscribeUsageStats,
      },
    },
  }),
}));

vi.mock("../../hooks/useSettings", () => ({
  useSettings: () => ({
    usageStatsEnabled: true,
    providerUsageWidgetEnabled: false,
    providerUsagePollMinutes: 2,
    modelPacingEnabled: false,
    modelPacingReservePercent: 10,
  }),
  useUpdateSettings: () => ({ updateSettings: usageHarness.updateSettings }),
}));

const totals = {
  generatingMs: 3_661_000,
  outputTokens: 250_000,
  userMessages: 42,
};

const snapshot = {
  totals,
  today: {
    day: "2026-07-21",
    generatingMs: 61_000,
    outputTokens: 25_000,
    userMessages: 4,
  },
  activeSessionCount: 0,
  collectionEnabled: true,
  asOfMs: Date.now(),
};

describe("UsageStatsPanel", () => {
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;

  beforeEach(() => {
    usageHarness.reset(
      {
        ...snapshot,
        days: [snapshot.today],
        tokenBreakdown: [
          {
            provider: "codex",
            model: "gpt-5.6-codex",
            outputTokens: 100_000,
            cachedInputTokens: 850_000,
            cacheWriteInputTokens: 45_000,
            compactedInputTokens: 120_000,
          },
          {
            provider: "codex",
            model: "gpt-5.6-codex-mini",
            outputTokens: 25_000,
            cachedInputTokens: 90_000,
            cacheWriteInputTokens: 8_000,
            compactedInputTokens: 0,
          },
          {
            provider: "claudeAgent",
            model: "claude-opus-5",
            outputTokens: 75_000,
            cachedInputTokens: 300_000,
            cacheWriteInputTokens: 30_000,
            compactedInputTokens: 40_000,
          },
        ],
      },
      snapshot,
    );
  });

  afterEach(async () => {
    const teardown = mounted?.cleanup ?? mounted?.unmount;
    await teardown?.call(mounted).catch(() => {});
    mounted = null;
    document.body.innerHTML = "";
  });

  it("renders stored provider and model token attribution with earlier usage separated", async () => {
    mounted = await render(<UsageStatsPanel />);

    const outputBreakdown = page.getByLabelText("Token usage by provider and model");
    await expect.element(page.getByText("Tokens by provider and model")).toBeVisible();
    await expect.element(page.getByText("200,000 attributed")).toBeVisible();
    await expect.element(outputBreakdown.getByText("Codex", { exact: true })).toBeVisible();
    await expect.element(outputBreakdown.getByText("Claude", { exact: true })).toBeVisible();
    await expect.element(outputBreakdown.getByText("gpt-5.6-codex", { exact: true })).toBeVisible();
    await expect
      .element(outputBreakdown.getByText("gpt-5.6-codex-mini", { exact: true }))
      .toBeVisible();
    await expect.element(outputBreakdown.getByText("claude-opus-5", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Earlier usage")).toBeVisible();
    await expect
      .element(page.getByText("Recorded before provider and model attribution"))
      .toBeVisible();
    await expect.element(page.getByText("Token efficiency by model")).toBeVisible();
    await expect.element(page.getByText("1,240,000 cache-reused")).toBeVisible();
    await expect
      .element(page.getByRole("meter", { name: "gpt-5.6-codex cache-reused input" }))
      .toHaveAttribute("aria-valuenow", "850000");
    await expect
      .element(page.getByRole("meter", { name: "claude-opus-5 context removed" }))
      .toHaveAttribute("aria-valuenow", "40000");
    expect(usageHarness.getUsageStats).toHaveBeenCalledTimes(1);
    expect(usageHarness.subscribeUsageStats).toHaveBeenCalledTimes(1);
  });

  it("renders a quiet empty state before attributed tokens exist", async () => {
    usageHarness.reset(
      {
        ...snapshot,
        totals: { ...totals, outputTokens: 0 },
        days: [],
        tokenBreakdown: [],
      },
      { ...snapshot, totals: { ...totals, outputTokens: 0 } },
    );

    mounted = await render(<UsageStatsPanel />);

    await expect
      .element(
        page.getByText(
          "Provider and model attribution will appear after output tokens are recorded.",
        ),
      )
      .toBeVisible();
  });

  it("shows separate daily usage by role and estimates one model at explicit rates", async () => {
    const accounting = {
      provider: "codex",
      model: "fixture-model",
      role: "primary",
      day: snapshot.today.day,
      inputTokens: 1_000_000,
      cachedInputTokens: 600_000,
      cacheWriteInputTokens: 100_000,
      outputTokens: 200_000,
      reasoningOutputTokens: 20_000,
    };
    usageHarness.reset(
      {
        ...snapshot,
        days: [snapshot.today],
        tokenBreakdown: [],
        accountingDays: [
          accounting,
          {
            ...accounting,
            role: "child",
            model: "fixture-worker",
            inputTokens: 350_000,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
          },
        ],
      },
      snapshot,
    );
    mounted = await render(<UsageStatsPanel />);
    await expect.element(page.getByText("60.0% cache reuse")).toBeVisible();
    await expect.element(page.getByRole("rowheader", { name: /fixture-model/ })).toBeVisible();

    await page.getByLabelText("Day", { exact: true }).selectOptions("2026-07-20");
    await expect.element(page.getByText("No detailed usage recorded for this day.")).toBeVisible();
    await page.getByLabelText("Agent role").selectOptions("child");
    await expect.element(page.getByText("0% cache reuse", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("rowheader", { name: /fixture-worker/ })).toBeVisible();
    await expect
      .element(page.getByRole("rowheader", { name: /fixture-model/ }))
      .not.toBeInTheDocument();

    await page.getByLabelText("Agent role").selectOptions("primary");
    await page.getByText("API rate calculator", { exact: true }).click();
    await page
      .getByLabelText("Provider and model", { exact: true })
      .selectOptions(page.getByRole("option", { name: "Codex · fixture-model" }));
    await page.getByRole("button", { name: "Estimate", exact: true }).click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a rate");
    await page.getByLabelText("Uncached input rate").fill("2");
    await page.getByLabelText("Cache reads rate").fill("0.2");
    await page.getByLabelText("Cache writes rate").fill("3");
    await page.getByLabelText("Output rate").fill("10");
    await page.getByRole("button", { name: "Estimate", exact: true }).click();
    await expect.element(page.getByText("$3.02", { exact: true })).toBeVisible();
    await expect.element(page.getByText("$0.98", { exact: true })).toBeVisible();
  });

  it("shows recorded input when resumed Claude work has no recorded output", async () => {
    usageHarness.reset(
      {
        ...snapshot,
        days: [snapshot.today],
        tokenBreakdown: [],
        accountingDays: [
          {
            day: snapshot.today.day,
            provider: "claudeAgent",
            model: "fixture-resumed",
            role: "primary",
            inputTokens: 1_000_000,
            cachedInputTokens: 600_000,
            cacheWriteInputTokens: 100_000,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
        ],
      },
      snapshot,
    );

    mounted = await render(<UsageStatsPanel />);
    await expect.element(page.getByText(/^Recorded daily tokens/)).toBeVisible();
    await expect
      .element(page.getByText(/Claude can report input before output is available/))
      .toBeVisible();
    await expect.element(page.getByText(/Primary counts can include delegated work/)).toBeVisible();
    await expect.element(page.getByText("None recorded", { exact: true }).first()).toBeVisible();
    await expect
      .element(page.getByRole("row", { name: /fixture-resumed/ }))
      .toHaveTextContent("None recorded");

    await page.getByText("API rate calculator", { exact: true }).click();
    await page
      .getByLabelText("Provider and model", { exact: true })
      .selectOptions(page.getByRole("option", { name: "Claude · fixture-resumed", exact: true }));
    await page.getByLabelText("Uncached input rate").fill("2");
    await page.getByLabelText("Cache reads rate").fill("0.2");
    await page.getByLabelText("Cache writes rate").fill("3");
    await page.getByLabelText("Output rate").fill("10");
    await page.getByRole("button", { name: "Estimate", exact: true }).click();

    await expect.element(page.getByText("$1.02", { exact: true })).toBeVisible();
    await expect.element(page.getByText("$0.98", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/lower bound at your rates/)).toBeVisible();
    await expect
      .element(page.getByText(/Days with recorded input and no recorded output \(1\)/))
      .toBeVisible();
    await expect
      .element(page.getByText("Estimated net cache savings on recorded input", { exact: true }))
      .toBeVisible();
  });

  it("explains that Model Pacing is advisory and requires the usage widget", async () => {
    mounted = await render(<UsageStatsPanel />);

    await expect.element(page.getByText("Model Pacing", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText(/never reroute chats or claim token or dollar savings/i))
      .toBeVisible();
    await expect.element(page.getByRole("switch", { name: "Enable Model Pacing" })).toBeDisabled();
    await expect
      .element(page.getByRole("combobox", { name: "Model Pacing reserve buffer" }))
      .toBeDisabled();
  });
});
