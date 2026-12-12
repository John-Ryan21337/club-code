import type { ProviderRuntimeEvent } from "@cafecode/contracts";
import {
  assistantCompletionSourceThreadId,
  isProviderAssistantCompletion,
  nativeCodexAssistantCompletionProof,
} from "@cafecode/shared/providerRuntimeEventCompaction";

export function hasRenderableAssistantText(text: string | undefined): boolean {
  return (text?.trim().length ?? 0) > 0;
}

/** Recover lost deltas only from an intact native completion for this exact item. */
export function isAuthoritativeCodexAssistantCompletion(
  event: ProviderRuntimeEvent,
  messageId: string,
): boolean {
  const proof = nativeCodexAssistantCompletionProof(event);
  return proof !== undefined && messageId === `assistant:${proof.itemId}`;
}

export { assistantCompletionSourceThreadId, nativeCodexAssistantCompletionProof };

export function assistantCompletionTextUnavailable(event: ProviderRuntimeEvent): boolean {
  return (
    isProviderAssistantCompletion(event) &&
    (event.compaction !== undefined ||
      event.payload.assistantCompletion?.textStatus === "oversized" ||
      event.payload.assistantCompletion?.textStatus === "legacy-compacted")
  );
}

export function completedAssistantTextDelta(input: {
  readonly projectedText: string | undefined;
  readonly bufferedText: string;
  readonly fallbackText: string | undefined;
  readonly streamObserved?: boolean;
}): string {
  // Upstream Codex TUI 0.144.3 treats a completed assistant item as redundant
  // once its stream controller has observed deltas. Cafe follows that rule for
  // append events: flush only the coalesced tail, then let the separate terminal
  // message event consolidate to cryptographically verified canonical text.
  // Consulting a lagging SQL projection here can append the entire stream a
  // second time when that projection still contains only the first token.
  if (input.streamObserved === true) {
    return input.bufferedText;
  }

  const fallbackText = input.fallbackText;
  if (!hasRenderableAssistantText(fallbackText)) {
    return input.bufferedText;
  }
  const finalFallbackText = fallbackText!;

  const projectedText = input.projectedText ?? "";
  const projectedAndBufferedText = `${projectedText}${input.bufferedText}`;
  if (projectedAndBufferedText.length === 0) {
    return finalFallbackText;
  }

  if (finalFallbackText.startsWith(projectedAndBufferedText)) {
    return `${input.bufferedText}${finalFallbackText.slice(projectedAndBufferedText.length)}`;
  }

  if (input.bufferedText.length > 0) {
    return input.bufferedText;
  }

  // Codex item/completed carries the authoritative final assistant item text.
  // When Cafe has only projected a streamed prefix, append exactly the missing
  // suffix before the terminal marker. Do not append divergent completion text:
  // that would duplicate visible content and corrupt the append-only message
  // event stream. Divergence remains visible through provider/runtime logs.
  return finalFallbackText.startsWith(projectedText)
    ? finalFallbackText.slice(projectedText.length)
    : "";
}

export function assistantCompletionTextFromRuntimeEvent(
  event: ProviderRuntimeEvent,
): string | undefined {
  return isProviderAssistantCompletion(event) && !assistantCompletionTextUnavailable(event)
    ? event.payload.detail
    : undefined;
}

export type PrefixSafeAssistantRepair =
  | {
      readonly type: "append";
      readonly suffix: string;
    }
  | {
      readonly type: "unchanged";
    }
  | {
      readonly type: "empty-completion";
    }
  | {
      readonly type: "diverged";
    };

export function prefixSafeAssistantRepairSuffix(input: {
  readonly projectedText: string;
  readonly completionText: string | undefined;
}): PrefixSafeAssistantRepair {
  if (!hasRenderableAssistantText(input.completionText)) {
    return { type: "empty-completion" };
  }

  const completionText = input.completionText!;
  if (!completionText.startsWith(input.projectedText)) {
    return { type: "diverged" };
  }

  const suffix = completionText.slice(input.projectedText.length);
  if (!hasRenderableAssistantText(suffix)) {
    return { type: "unchanged" };
  }
  return {
    type: "append",
    suffix,
  };
}
