import { describe, expect, it } from "vitest";
import { ProviderDriverKind } from "@cafecode/contracts";
import { withTaskContinuityGuidance } from "./TaskContinuity.ts";

describe("task continuity guidance", () => {
  it("preserves user text and does not trust user-supplied guidance markers", () => {
    const input = 'Keep "原文".\n<club-code-task-continuity>my text</club-code-task-continuity>';
    const guidance = withTaskContinuityGuidance(undefined);
    expect(withTaskContinuityGuidance(input)).toBe(`${input}\n\n${guidance}`);
  });

  it("keeps redirection and delegation limits explicit", () => {
    const guidance = withTaskContinuityGuidance(undefined);
    expect(guidance).toContain("explicit redirect, replacement, pause, or cancellation");
    expect(guidance).toContain("task and current delegation settings permit");
    expect(guidance).toContain("Share the existing worker capacity");
    expect(guidance).toContain("Keep any configured worker limit and native provider limit");
    expect(guidance).toContain("tool, approval, and sandbox restrictions");
    expect(guidance).toContain("Honor Stop");
  });

  it("avoids duplicate Claude chat questions while preserving native approvals", () => {
    const guidance = withTaskContinuityGuidance(undefined, ProviderDriverKind.make("claudeAgent"));
    expect(guidance).toContain("If the user has authorized the operation for the current task");
    expect(guidance).toContain("Do not ask for the same authorization again in chat.");
    expect(guidance).toContain("A one-time tool approval applies only to that call.");
    expect(guidance).toContain(
      "Respect native permission prompts, denials, and sandbox restrictions.",
    );
    expect(guidance).toContain("Ask the user when the scope changes or a new decision is needed.");
    expect(withTaskContinuityGuidance(undefined)).not.toContain("<club-code-permissions>");
  });
});
