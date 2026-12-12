import {
  EventId,
  ProviderDriverKind,
  TurnId,
  type OrchestrationThreadActivity,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import type { ThreadSession } from "../types";
import { deriveGenerationRate } from "./generationRate";

const NOW = "2026-11-27T18:30:00.000Z";
const TURN_ID = TurnId.make("active-turn");
const turn = {
  turnId: TURN_ID,
  state: "running",
  requestedAt: NOW,
  startedAt: NOW,
  completedAt: null,
  assistantMessageId: null,
} as const;
const session: ThreadSession = {
  provider: ProviderDriverKind.make("codex"),
  status: "running",
  orchestrationStatus: "running",
  activeTurnId: TURN_ID,
  createdAt: NOW,
  updatedAt: NOW,
};

function activity(
  sequence: number,
  payload: unknown,
  overrides?: Partial<OrchestrationThreadActivity>,
): OrchestrationThreadActivity {
  return {
    id: EventId.make(`activity-${sequence}`),
    kind: "context-window.updated",
    tone: "info",
    turnId: TURN_ID,
    createdAt: NOW,
    summary: "Context window updated",
    sequence,
    payload,
    ...overrides,
  };
}

const response = (outputTokens: number, durationMs: number) => ({
  responseGeneration: { outputTokens, durationMs },
});

describe("deriveGenerationRate", () => {
  it.each(["codex", "claudeAgent"])("uses matched decode time for %s", (provider) => {
    const samples = [
      activity(1, response(360, 4_000)),
      activity(2, response(120, 2_000)),
      activity(3, { outputTokens: 7_000, durationMs: 100 }),
      activity(4, response(800, 5_000), { turnId: TurnId.make("other-turn") }),
    ];
    expect(
      deriveGenerationRate(
        samples,
        { ...session, provider: ProviderDriverKind.make(provider) },
        turn,
      ),
    ).toEqual({ tokensPerSecond: 78, measuredMs: 5_000 });
  });

  it("drops samples before a reroute on the active turn", () => {
    const prior = activity(1, response(75, 1_000));
    const reroute = activity(2, {}, { kind: "model.rerouted" });
    expect(deriveGenerationRate([prior, reroute], session, turn)).toBeNull();
    expect(
      deriveGenerationRate([prior, reroute, activity(3, response(20, 500))], session, turn),
    ).toEqual({ tokensPerSecond: 40, measuredMs: 500 });
  });

  it("drops invalid samples and completed, stopped, or mismatched bindings", () => {
    expect(
      deriveGenerationRate(
        [
          activity(1, response(0, 1_000)),
          activity(2, response(75, 0)),
          activity(3, response(10_000, 1)),
        ],
        session,
        turn,
      ),
    ).toBeNull();
    const sample = [activity(1, response(75, 1_000))];
    expect(
      deriveGenerationRate(sample, { ...session, orchestrationStatus: "stopped" }, turn),
    ).toBeNull();
    expect(deriveGenerationRate(sample, session, { ...turn, state: "completed" })).toBeNull();
    expect(
      deriveGenerationRate(sample, { ...session, activeTurnId: TurnId.make("replacement") }, turn),
    ).toBeNull();
    expect(
      deriveGenerationRate(
        sample,
        { ...session, provider: ProviderDriverKind.make("opencode") },
        turn,
      ),
    ).toBeNull();
  });
});
