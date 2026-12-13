import type { ProviderRuntimeEvent } from "@cafecode/contracts";
import * as Context from "effect/Context";

export const ProviderJournalBackpressure = Context.Reference<boolean>(
  "cafecode/provider/ProviderJournalBackpressure",
  { defaultValue: () => false },
);

export const PROVIDER_ADAPTER_EVENT_QUEUE_CAPACITY = 16;

const OUTPUT_WINDOW_MS = 250;
const OUTPUT_CHUNKS_PER_WINDOW = 8;
const MAX_TRACKED_OUTPUT_SOURCES = 512;

function outputSourceKey(event: ProviderRuntimeEvent): string | undefined {
  if (
    event.provider !== "codex" ||
    event.type !== "content.delta" ||
    event.payload.streamKind !== "command_output" ||
    event.raw?.source !== "codex.app-server.notification" ||
    event.raw.method !== "item/commandExecution/outputDelta" ||
    event.providerInstanceId === undefined ||
    event.turnId === undefined ||
    event.itemId === undefined ||
    event.requestId !== undefined ||
    event.providerRefs?.providerRequestId !== undefined
  ) {
    return undefined;
  }
  const native = event.raw.payload;
  if (
    typeof native !== "object" ||
    native === null ||
    !("threadId" in native) ||
    typeof native.threadId !== "string" ||
    native.threadId.length === 0 ||
    !("turnId" in native) ||
    typeof native.turnId !== "string" ||
    native.turnId.length === 0 ||
    !("itemId" in native) ||
    native.itemId !== event.itemId ||
    (event.providerRefs?.childProviderThreadId !== undefined &&
      event.providerRefs.childProviderThreadId !== native.threadId)
  ) {
    return undefined;
  }
  return JSON.stringify([
    event.providerInstanceId,
    event.threadId,
    event.turnId,
    native.threadId,
    native.turnId,
    native.itemId,
    event.payload.contentIndex,
    event.payload.summaryIndex,
  ]);
}

/** Preserve initial command evidence and continuing progress for each exact source. */
export function makeProviderCommandOutputSampler() {
  let windowStartedAt = Number.NEGATIVE_INFINITY;
  const counts = new Map<string, number>();
  return (event: ProviderRuntimeEvent, now: number): boolean => {
    const key = outputSourceKey(event);
    if (key === undefined || key.length > 8_192) return true;
    if (now < windowStartedAt || now - windowStartedAt >= OUTPUT_WINDOW_MS) {
      windowStartedAt = now;
      counts.clear();
    }
    const count = counts.get(key);
    if (count === undefined) {
      if (counts.size < MAX_TRACKED_OUTPUT_SOURCES) counts.set(key, 1);
      return true;
    }
    if (count >= OUTPUT_CHUNKS_PER_WINDOW) return false;
    counts.set(key, count + 1);
    return true;
  };
}
