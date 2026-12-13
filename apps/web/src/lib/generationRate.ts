import type { OrchestrationLatestTurn, OrchestrationThreadActivity } from "@cafecode/contracts";
import type { ThreadSession } from "../types";

const WINDOW_MS = 5_000;
const MAX_ACTIVITIES_SCANNED = 256;
const MAX_TOKENS_PER_SECOND = 5_000;

export interface GenerationRate {
  readonly tokensPerSecond: number;
  readonly measuredMs: number;
}

function readSample(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("responseGeneration" in payload)) return null;
  const sample = payload.responseGeneration;
  if (!sample || typeof sample !== "object") return null;
  const { outputTokens, durationMs } = sample as Record<string, unknown>;
  if (
    typeof outputTokens !== "number" ||
    typeof durationMs !== "number" ||
    !Number.isSafeInteger(outputTokens) ||
    !Number.isSafeInteger(durationMs) ||
    outputTokens < 1 ||
    durationMs < 1 ||
    (outputTokens * 1_000) / durationMs > MAX_TOKENS_PER_SECOND
  ) {
    return null;
  }
  return { outputTokens, durationMs };
}

export function deriveGenerationRate(
  activities: readonly OrchestrationThreadActivity[],
  session: ThreadSession | null,
  turn: OrchestrationLatestTurn | null,
): GenerationRate | null {
  if (
    turn?.state !== "running" ||
    session?.orchestrationStatus !== "running" ||
    session.activeTurnId !== turn.turnId ||
    (session.provider !== "codex" && session.provider !== "claudeAgent")
  ) {
    return null;
  }

  let tokens = 0;
  let measuredMs = 0;
  const oldestIndex = Math.max(0, activities.length - MAX_ACTIVITIES_SCANNED);
  for (let index = activities.length - 1; index >= oldestIndex && measuredMs < WINDOW_MS; index--) {
    const activity = activities[index];
    if (activity?.turnId !== turn.turnId) continue;
    if (activity.kind === "model.rerouted") break;
    if (activity.kind !== "context-window.updated") continue;
    const sample = readSample(activity.payload);
    if (!sample) continue;

    // Providers pair response output with measured decode time. A sample that
    // crosses the window edge contributes only its share of the window.
    const includedMs = Math.min(WINDOW_MS - measuredMs, sample.durationMs);
    tokens += (sample.outputTokens * includedMs) / sample.durationMs;
    measuredMs += includedMs;
  }
  return measuredMs > 0 ? { tokensPerSecond: (tokens * 1_000) / measuredMs, measuredMs } : null;
}

export function formatTokensPerSecond(rate: GenerationRate): string {
  if (rate.tokensPerSecond < 0.05) return `<${(0.1).toLocaleString()}`;
  return rate.tokensPerSecond.toLocaleString(undefined, {
    maximumFractionDigits: rate.tokensPerSecond < 10 ? 1 : 0,
  });
}
