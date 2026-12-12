import { describe, expect, it } from "vitest";
import { ProviderInstanceId } from "@cafecode/contracts";
import { codexContextWindowDescriptor, resolveCodexContextWindow } from "./CodexContextWindow.ts";

describe("Codex context budgets", () => {
  const selection = (model: string, value?: string) => ({
    instanceId: ProviderInstanceId.make("codex"),
    model,
    ...(value ? { options: [{ id: "contextWindow", value }] } : {}),
  });
  it("uses a smaller explicit budget and offers only pinned capacities", () => {
    expect(resolveCodexContextWindow(selection("gpt-6.2-sol"))).toBe(200_000);
    expect(resolveCodexContextWindow(selection("gpt-6.2-sol", "500k"))).toBe(500_000);
    expect(resolveCodexContextWindow(selection("gpt-6.2-astra", "272k"))).toBe(272_000);
    expect(resolveCodexContextWindow(selection("gpt-6.2-astra", "500k"))).toBe(200_000);
    expect(resolveCodexContextWindow(selection("gpt-6.2-sol", "872k"))).toBe(872_000);
    expect(resolveCodexContextWindow(selection("gpt-6.2-astra", "872k"))).toBe(872_000);
    expect(resolveCodexContextWindow(selection("gpt-6-astra"))).toBe(200_000);
    expect(codexContextWindowDescriptor("gpt-6-astra")).toMatchObject({
      currentValue: "200k",
      options: [{ id: "200k" }, { id: "272k" }, { id: "872k" }],
    });
    expect(resolveCodexContextWindow(selection("gpt-6.1-terra", "500k"))).toBe(500_000);
    expect(resolveCodexContextWindow(selection("gpt-6-astra", "872k"))).toBe(872_000);
    expect(resolveCodexContextWindow(selection("gpt-5.5", "872k"))).toBe(200_000);
    expect(resolveCodexContextWindow(selection("gpt-6-astra", "1m"))).toBe(200_000);
  });
  it("does not set hosted capacities for unknown, local, absent or prototype names", () => {
    for (const model of ["custom", "local-model", "constructor", "toString"]) {
      expect(codexContextWindowDescriptor(model)).toBeUndefined();
      expect(resolveCodexContextWindow(selection(model, "200k"))).toBeUndefined();
    }
    expect(resolveCodexContextWindow(selection("gpt-6-astra"), true)).toBeUndefined();
    expect(resolveCodexContextWindow(undefined)).toBeUndefined();
  });

  it("uses the pinned Astra capacities for hosted and Bedrock model IDs", () => {
    for (const model of [
      "gpt-6.3-astra",
      "openai.gpt-6.3-astra",
      "global.openai.gpt-6.3-astra",
      "us.openai.gpt-6.3-astra",
    ]) {
      expect(resolveCodexContextWindow(selection(model))).toBe(200_000);
      expect(resolveCodexContextWindow(selection(model, "272k"))).toBe(272_000);
      expect(resolveCodexContextWindow(selection(model, "872k"))).toBe(872_000);
      expect(resolveCodexContextWindow(selection(model), true)).toBeUndefined();
    }
    expect(resolveCodexContextWindow(selection("custom.openai.gpt-6.3-astra"))).toBeUndefined();
    expect(resolveCodexContextWindow(selection("gpt-6.1-sol", "272k"))).toBe(272_000);
    expect(resolveCodexContextWindow(selection("gpt-6.1-sol", "500k"))).toBe(500_000);
  });
});
