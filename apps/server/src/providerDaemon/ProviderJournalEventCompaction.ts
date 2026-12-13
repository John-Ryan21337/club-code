import * as Crypto from "node:crypto";
import type { ProviderRuntimeEvent as ProviderRuntimeEventValue } from "@cafecode/contracts";

const TURN_DIFF_JOURNAL_PREVIEW_CHARS = 4_096;
export const TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS = 256 * 1024;

function hashTextSha256(text: string): string {
  return Crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function readRecordPayload(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function compactTurnDiffEventForJournal(
  event: ProviderRuntimeEventValue,
): ProviderRuntimeEventValue {
  if (event.type !== "turn.diff.updated") {
    return event;
  }

  const diff = event.payload.unifiedDiff;
  const rawPayload = readRecordPayload(event.raw?.payload);
  const rawDiff = typeof rawPayload.diff === "string" ? rawPayload.diff : undefined;
  const sourceDiff = rawDiff ?? diff;
  if (
    sourceDiff.length <= TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS &&
    rawDiff === undefined &&
    diff.length <= TURN_DIFF_JOURNAL_PREVIEW_CHARS
  ) {
    return event;
  }

  const safeRawPayload = { ...rawPayload };
  delete safeRawPayload.diff;
  const diffPreview = sourceDiff.slice(0, TURN_DIFF_JOURNAL_PREVIEW_CHARS);
  return {
    ...event,
    payload: {
      unifiedDiff: diffPreview,
    },
    raw: {
      ...(event.raw ?? { source: "codex.app-server.notification" as const }),
      payload: {
        ...safeRawPayload,
        diffPreview,
        diffCharLength: sourceDiff.length,
        diffSha256: hashTextSha256(sourceDiff),
        diffTruncated: sourceDiff.length > TURN_DIFF_JOURNAL_PREVIEW_CHARS,
        compactedForProviderJournal: true,
      },
    },
  };
}
