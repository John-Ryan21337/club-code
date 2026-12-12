import { describe, expect, it } from "vitest";

import { parseClaudeAccountUsage } from "./claudeAccountUsage.ts";

const CHECKED_AT = "2026-07-27T09:00:00.000Z";

describe("parseClaudeAccountUsage", () => {
  it("maps plan, model, and paid extra-usage facts without session or account details", () => {
    const parsed = parseClaudeAccountUsage(
      {
        session: {
          total_cost_usd: 42,
          model_usage: { secret: { inputTokens: 123 } },
        },
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: {
            utilization: 100,
            utilization_precise: 99.9,
            resets_at: "2026-07-27T10:00:00.000Z",
          },
          seven_day: {
            utilization: 45.5,
            resets_at: "2026-08-01T09:00:00.000Z",
          },
          seven_day_opus: {
            utilization: 60,
            resets_at: "2026-08-01T09:00:00.000Z",
          },
          model_scoped: [
            {
              display_name: "Fable",
              utilization: 12,
              utilization_precise: 12.5,
              resets_at: "2026-08-01T09:00:00.000Z",
            },
          ],
          extra_usage: {
            is_enabled: true,
            monthly_limit: 10_000,
            used_credits: 2_750,
            utilization: 27.5,
            currency: "USD",
          },
        },
        behaviors: {
          week: {
            skills: [{ name: "private-skill", pct: 100 }],
          },
        },
      },
      CHECKED_AT,
    );

    expect(parsed).toEqual({
      checkedAt: CHECKED_AT,
      rateLimits: {
        limitId: "claude",
        limitName: "Claude",
        planType: "max",
        primary: {
          usedPercent: 100,
          usedPercentPrecise: 99.9,
          windowDurationMins: 300,
          resetsAt: 1_785_146_400,
          checkedAt: CHECKED_AT,
        },
        secondary: {
          usedPercent: 45.5,
          windowDurationMins: 10_080,
          resetsAt: 1_785_574_800,
          checkedAt: CHECKED_AT,
        },
      },
      rateLimitsByLimitId: {
        claude: expect.any(Object),
        "claude-opus": {
          limitId: "claude-opus",
          limitName: "Opus",
          planType: "max",
          secondary: {
            usedPercent: 60,
            windowDurationMins: 10_080,
            resetsAt: 1_785_574_800,
            checkedAt: CHECKED_AT,
          },
        },
        "claude-model-1": {
          limitId: "claude-model-1",
          limitName: "Fable",
          planType: "max",
          secondary: {
            usedPercent: 12,
            usedPercentPrecise: 12.5,
            windowDurationMins: 10_080,
            resetsAt: 1_785_574_800,
            checkedAt: CHECKED_AT,
          },
        },
      },
      paidUsage: {
        status: "enabled",
        checkedAt: CHECKED_AT,
        used: "27.5",
        limit: "100",
        utilizationPercent: 27.5,
        remainingPercent: 72.5,
        currency: "USD",
      },
    });
    expect(JSON.stringify(parsed)).not.toContain("private-skill");
    expect(JSON.stringify(parsed)).not.toContain("total_cost_usd");
  });

  it("drops invalid and null display precision without losing authoritative percentages", () => {
    const parsed = parseClaudeAccountUsage(
      {
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 7, utilization_precise: 100.1 },
          seven_day: { utilization: 20, utilization_precise: null },
          model_scoped: [
            { display_name: "Fable", utilization: 0, utilization_precise: 0 },
            { display_name: "Opus", utilization: 12, utilization_precise: "12.4" },
          ],
        },
      },
      CHECKED_AT,
    );
    expect(parsed?.rateLimits.primary).toMatchObject({ usedPercent: 7 });
    expect(parsed?.rateLimits.primary).not.toHaveProperty("usedPercentPrecise");
    expect(parsed?.rateLimits.secondary).toMatchObject({ usedPercent: 20 });
    expect(parsed?.rateLimits.secondary).not.toHaveProperty("usedPercentPrecise");
    expect(parsed?.rateLimitsByLimitId?.["claude-model-1"]?.secondary).toMatchObject({
      usedPercent: 0,
      usedPercentPrecise: 0,
    });
    expect(parsed?.rateLimitsByLimitId?.["claude-model-2"]?.secondary).not.toHaveProperty(
      "usedPercentPrecise",
    );
  });

  it("decodes decorated subscription strings and canonicalizes the reported plan", () => {
    // Regression: the decoder exact-matched bare plan names, so a decorated
    // `subscription_type` discarded the entire `/usage` response.
    for (const [reported, expectedPlanType] of [
      ["Claude Max", "max"],
      ["Claude Max 20x Subscription", "max"],
      ["claude_pro", "pro"],
      ["Claude Team Subscription", "team"],
    ] as const) {
      const parsed = parseClaudeAccountUsage(
        {
          subscription_type: reported,
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 20, resets_at: "2026-07-27T10:00:00.000Z" },
          },
        },
        CHECKED_AT,
      );
      expect(parsed?.rateLimits.planType).toBe(expectedPlanType);
      expect(parsed?.rateLimits.primary?.usedPercent).toBe(20);
    }
  });

  it("rejects subscription strings that name no known plan family", () => {
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: "some-future-plan",
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 20, resets_at: "2026-07-27T10:00:00.000Z" } },
        },
        CHECKED_AT,
      ),
    ).toBeUndefined();
  });

  it("returns a checked empty snapshot when subscription limits do not apply", () => {
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: null,
          rate_limits_available: false,
          rate_limits: null,
        },
        CHECKED_AT,
      ),
    ).toEqual({
      checkedAt: CHECKED_AT,
      rateLimits: {
        limitId: "claude",
        limitName: "Claude",
      },
    });
  });

  it("preserves reset-only windows and disabled extra usage", () => {
    const parsed = parseClaudeAccountUsage(
      {
        subscription_type: "pro",
        rate_limits_available: true,
        rate_limits: {
          five_hour: {
            utilization: null,
            resets_at: "2026-07-27T10:00:00.000Z",
          },
          extra_usage: {
            is_enabled: false,
            monthly_limit: null,
            used_credits: null,
            utilization: null,
            currency: null,
          },
        },
      },
      CHECKED_AT,
    );

    expect(parsed?.rateLimits.primary).toEqual({
      windowDurationMins: 300,
      resetsAt: 1_785_146_400,
      checkedAt: CHECKED_AT,
    });
    expect(parsed?.paidUsage).toEqual({ status: "disabled", checkedAt: CHECKED_AT });
  });

  it("fails closed on malformed or out-of-range experimental responses", () => {
    expect(parseClaudeAccountUsage(null, CHECKED_AT)).toBeUndefined();
    expect(parseClaudeAccountUsage({ rate_limits_available: "yes" }, CHECKED_AT)).toBeUndefined();
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 101, resets_at: null } },
        },
        CHECKED_AT,
      ),
    ).toBeUndefined();
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: null,
          rate_limits_available: true,
          rate_limits: {},
        },
        CHECKED_AT,
      ),
    ).toBeUndefined();
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: {
            extra_usage: {
              is_enabled: true,
              monthly_limit: -1,
              used_credits: 0,
              utilization: 0,
            },
          },
        },
        CHECKED_AT,
      ),
    ).toBeUndefined();
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: "unexpected-enterprise-plan",
          rate_limits_available: false,
        },
        CHECKED_AT,
      ),
    ).toBeUndefined();
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 1, resets_at: "next Tuesday" },
          },
        },
        CHECKED_AT,
      ),
    ).toBeUndefined();
    expect(
      parseClaudeAccountUsage(
        {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: {
            extra_usage: {
              is_enabled: true,
              monthly_limit: 10,
              used_credits: 1,
              utilization: 10,
              currency: "$",
            },
          },
        },
        CHECKED_AT,
      ),
    ).toBeUndefined();
  });
});
