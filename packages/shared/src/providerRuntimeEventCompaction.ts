// @effect-diagnostics nodeBuiltinImport:off
import * as Crypto from "node:crypto";

import type { NativeCodexAssistantCompletion, ProviderRuntimeEvent } from "@cafecode/contracts";

import {
  PROVIDER_PIPELINE_POLICY,
  type ProviderPipelinePolicy,
  utf8ByteLength,
} from "./providerPipelinePolicy.ts";

const IDENTITY_KEYS = new Set([
  "eventId",
  "threadId",
  "turnId",
  "itemId",
  "requestId",
  "taskId",
  "hookId",
  "toolUseId",
  "providerThreadId",
  "providerTurnId",
  "providerItemId",
  "providerRequestId",
  "realtimeSessionId",
]);
const COMMAND_KEYS = new Set(["command", "cmd", "argv"]);

interface MutableCompactionStats {
  truncatedStrings: number;
  omittedArrayItems: number;
  omittedObjectKeys: number;
  depthOmissions: number;
}

export interface ProviderRuntimeEventCompactionStats extends MutableCompactionStats {
  readonly compacted: boolean;
  readonly originalEncodedBytes: number;
  readonly compactedEncodedBytes: number;
  readonly sha256: string | null;
}

export interface CompactProviderRuntimeEventResult {
  readonly event: ProviderRuntimeEvent;
  readonly stats: ProviderRuntimeEventCompactionStats;
}

export const ASSISTANT_COMPLETION_MAX_BYTES = 1024 * 1024;
const NATIVE_THREAD_ID = /^[\w.:-]{1,256}$/u;

type AssistantCompletionEvent = Extract<
  ProviderRuntimeEvent,
  { readonly type: "item.completed" }
> & {
  readonly payload: { readonly itemType: "assistant_message" };
};

export function isProviderAssistantCompletion(
  event: ProviderRuntimeEvent,
): event is AssistantCompletionEvent {
  return event.type === "item.completed" && event.payload.itemType === "assistant_message";
}

type AssistantTextDeltaEvent = Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }> & {
  readonly payload: { readonly streamKind: "assistant_text" };
};

export function isProviderAssistantTextDelta(
  event: ProviderRuntimeEvent,
): event is AssistantTextDeltaEvent {
  return event.type === "content.delta" && event.payload.streamKind === "assistant_text";
}

export function providerRuntimeEventMaxBytes(
  event: ProviderRuntimeEvent,
  policy: ProviderPipelinePolicy = PROVIDER_PIPELINE_POLICY,
): number {
  return isProviderAssistantCompletion(event) || isProviderAssistantTextDelta(event)
    ? ASSISTANT_COMPLETION_MAX_BYTES
    : policy.canonicalEventMaxBytes;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function compactAssistantTextDelta(
  original: AssistantTextDeltaEvent,
  originalEncodedBytes: number,
): CompactProviderRuntimeEventResult {
  const { raw, compaction, ...base } = original;
  const threadId = record(raw?.payload)?.threadId;
  const routingRaw =
    raw !== undefined && typeof threadId === "string" && NATIVE_THREAD_ID.test(threadId)
      ? { source: raw.source, payload: { threadId } }
      : undefined;
  const deltaTextStatus =
    original.payload.deltaTextStatus ?? (compaction === undefined ? undefined : "legacy-compacted");
  let event: AssistantTextDeltaEvent = {
    ...base,
    ...(routingRaw === undefined ? {} : { raw: routingRaw }),
    payload:
      deltaTextStatus === undefined
        ? original.payload
        : { ...original.payload, delta: "", deltaTextStatus },
  };
  let compactedEncodedBytes = utf8ByteLength(JSON.stringify(event));
  if (compactedEncodedBytes > ASSISTANT_COMPLETION_MAX_BYTES) {
    event = { ...event, payload: { ...event.payload, delta: "", deltaTextStatus: "oversized" } };
    compactedEncodedBytes = utf8ByteLength(JSON.stringify(event));
  }
  if (compactedEncodedBytes > ASSISTANT_COMPLETION_MAX_BYTES) {
    throw new RangeError("assistant text delta identity exceeds the canonical event size limit");
  }

  return {
    event,
    stats: {
      compacted: compactedEncodedBytes !== originalEncodedBytes,
      originalEncodedBytes,
      compactedEncodedBytes,
      sha256: null,
      truncatedStrings: Number(original.payload.delta !== event.payload.delta),
      omittedArrayItems: 0,
      omittedObjectKeys: Number(raw !== undefined),
      depthOmissions: 0,
    },
  };
}

/** The native channel also routes terminal edges whose exact body is unavailable. */
export function assistantCompletionSourceThreadId(event: ProviderRuntimeEvent): string | undefined {
  if (!isProviderAssistantCompletion(event)) return undefined;
  const { assistantCompletion, assistantSourceThreadId } = event.payload;
  const source =
    assistantSourceThreadId ??
    record(event.raw?.payload)?.threadId ??
    (assistantCompletion?.textStatus === "exact"
      ? assistantCompletion.nativeCodex?.threadId
      : undefined);
  return typeof source === "string" && NATIVE_THREAD_ID.test(source) ? source : undefined;
}

function hashAssistantText(text: string): string {
  return Crypto.createHash("sha256").update(text, "utf16le").digest("hex");
}

function matchesNativeCodexIdentity(
  event: AssistantCompletionEvent,
  identity: { readonly threadId: string; readonly turnId: string; readonly itemId: string },
): boolean {
  if (
    !NATIVE_THREAD_ID.test(identity.threadId) ||
    !identity.turnId ||
    !event.turnId ||
    identity.itemId !== event.itemId ||
    (event.payload.assistantSourceThreadId !== undefined &&
      event.payload.assistantSourceThreadId !== identity.threadId) ||
    (event.providerRefs?.providerItemId !== undefined &&
      event.providerRefs.providerItemId !== identity.itemId)
  ) {
    return false;
  }

  const childThreadId = event.providerRefs?.childProviderThreadId;
  return childThreadId === undefined
    ? identity.turnId === event.turnId
    : identity.threadId === childThreadId;
}

/** Get the native identity only after verifying that it attests to this exact item and text. */
export function nativeCodexAssistantCompletionProof(
  event: ProviderRuntimeEvent,
): NativeCodexAssistantCompletion | undefined {
  if (
    !isProviderAssistantCompletion(event) ||
    event.provider !== "codex" ||
    event.payload.status !== "completed" ||
    event.compaction !== undefined ||
    !event.payload.detail?.trim()
  ) {
    return undefined;
  }

  const { assistantCompletion, detail } = event.payload;
  if (assistantCompletion !== undefined) {
    if (assistantCompletion.textStatus !== "exact") return undefined;
    const proof = assistantCompletion.nativeCodex;
    return proof !== undefined &&
      matchesNativeCodexIdentity(event, proof) &&
      proof.textSha256 === hashAssistantText(detail)
      ? proof
      : undefined;
  }

  if (
    event.raw?.source !== "codex.app-server.notification" ||
    event.raw.method !== "item/completed"
  ) {
    return undefined;
  }

  const data = record(event.payload.data);
  const raw = record(event.raw.payload);
  const item = record(data?.item);
  const rawItem = record(raw?.item);
  const threadId = data?.threadId;
  const turnId = data?.turnId;
  const itemId = item?.id;
  if (
    typeof threadId !== "string" ||
    typeof turnId !== "string" ||
    typeof itemId !== "string" ||
    !matchesNativeCodexIdentity(event, { threadId, turnId, itemId }) ||
    raw?.threadId !== threadId ||
    raw.turnId !== turnId ||
    item?.type !== "agentMessage" ||
    rawItem?.type !== "agentMessage" ||
    rawItem.id !== itemId ||
    item.text !== detail ||
    rawItem.text !== detail ||
    rawItem.phase !== item.phase
  ) {
    return undefined;
  }

  const phase = item.phase;
  return {
    threadId,
    turnId,
    itemId,
    ...(phase === "commentary" || phase === "partial_answer" || phase === "final_answer"
      ? { phase }
      : {}),
    textSha256: hashAssistantText(detail),
  };
}

function compactAssistantCompletion(
  original: AssistantCompletionEvent,
  originalEncodedBytes: number,
  policy: ProviderPipelinePolicy,
): CompactProviderRuntimeEventResult {
  const { raw, compaction, payload, ...identity } = original;
  const { data, detail, title, status, itemType, assistantCompletion } = payload;
  const questions = payload.questions?.map(({ title, options }) => ({
    title,
    ...(options === undefined ? {} : { options }),
  }));
  const sourceThreadId = assistantCompletionSourceThreadId(original);
  const limitedTitle =
    title !== undefined && title.length <= policy.canonicalTextPreviewChars ? title : undefined;
  const textStatus =
    compaction !== undefined
      ? "legacy-compacted"
      : assistantCompletion?.textStatus === "oversized" ||
          assistantCompletion?.textStatus === "legacy-compacted"
        ? assistantCompletion.textStatus
        : undefined;
  const base = {
    ...identity,
    payload: {
      itemType,
      ...(status === undefined ? {} : { status }),
      ...(sourceThreadId === undefined ? {} : { assistantSourceThreadId: sourceThreadId }),
      ...(limitedTitle === undefined ? {} : { title: limitedTitle }),
    },
  } satisfies AssistantCompletionEvent;
  const exact = textStatus === undefined && detail !== undefined && detail.length > 0;
  const oversized = exact && detail.length > ASSISTANT_COMPLETION_MAX_BYTES;
  const proof = exact && !oversized ? nativeCodexAssistantCompletionProof(original) : undefined;

  let event: AssistantCompletionEvent = {
    ...base,
    payload: {
      ...base.payload,
      ...(questions === undefined ? {} : { questions }),
      ...(exact && !oversized ? { detail } : {}),
      ...(textStatus !== undefined
        ? { assistantCompletion: { textStatus } }
        : oversized
          ? { assistantCompletion: { textStatus: "oversized" } }
          : exact
            ? { assistantCompletion: { textStatus: "exact", nativeCodex: proof } }
            : {}),
    },
  };
  let compactedEncodedBytes = utf8ByteLength(JSON.stringify(event));

  if (compactedEncodedBytes > ASSISTANT_COMPLETION_MAX_BYTES) {
    // Keep the terminal edge even when the exact answer cannot fit. Remove the
    // body as a whole so no consumer mistakes a preview for final text.
    event = {
      ...base,
      payload: {
        ...base.payload,
        ...(questions === undefined ? {} : { questions }),
        assistantCompletion: { textStatus: textStatus ?? "oversized" },
      },
    };
    compactedEncodedBytes = utf8ByteLength(JSON.stringify(event));
    if (compactedEncodedBytes > ASSISTANT_COMPLETION_MAX_BYTES) {
      event = {
        ...base,
        payload: {
          itemType,
          ...(status === undefined ? {} : { status }),
          ...(sourceThreadId === undefined ? {} : { assistantSourceThreadId: sourceThreadId }),
          assistantCompletion: { textStatus: textStatus ?? "oversized" },
        },
      };
      compactedEncodedBytes = utf8ByteLength(JSON.stringify(event));
    }
  }
  if (compactedEncodedBytes > ASSISTANT_COMPLETION_MAX_BYTES) {
    throw new RangeError("assistant completion identity exceeds the canonical event size limit");
  }

  return {
    event,
    stats: {
      compacted:
        raw !== undefined ||
        data !== undefined ||
        compaction !== undefined ||
        compactedEncodedBytes !== originalEncodedBytes,
      originalEncodedBytes,
      compactedEncodedBytes,
      sha256: null,
      truncatedStrings: detail !== undefined && event.payload.detail === undefined ? 1 : 0,
      omittedArrayItems:
        questions !== undefined && event.payload.questions === undefined ? questions.length : 0,
      omittedObjectKeys: Number(raw !== undefined) + Number(data !== undefined),
      depthOmissions: 0,
    },
  };
}

function safePreview(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const end = Math.max(0, maxChars - 1);
  const preview = value.slice(0, end);
  const last = preview.charCodeAt(preview.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? preview.slice(0, -1) : preview}…`;
}

function compactUnknown(
  value: unknown,
  key: string | null,
  depth: number,
  stats: MutableCompactionStats,
  policy: ProviderPipelinePolicy,
  aggressive: boolean,
): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (key !== null && IDENTITY_KEYS.has(key) && !aggressive) return value;
    const normalLimit =
      key !== null && COMMAND_KEYS.has(key)
        ? policy.canonicalCommandPreviewChars
        : policy.canonicalTextPreviewChars;
    const limit = aggressive ? Math.min(normalLimit, 1_024) : normalLimit;
    if (value.length <= limit) return value;
    stats.truncatedStrings += 1;
    return safePreview(value, limit);
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object" || value === undefined) return String(value);
  if (depth >= policy.canonicalMaxDepth) {
    stats.depthOmissions += 1;
    return Array.isArray(value)
      ? `[array omitted at depth ${depth}]`
      : `[object omitted at depth ${depth}]`;
  }
  if (Array.isArray(value)) {
    const maxItems = aggressive
      ? Math.min(policy.canonicalMaxArrayItems, 16)
      : policy.canonicalMaxArrayItems;
    const output = value
      .slice(0, maxItems)
      .map((entry) => compactUnknown(entry, null, depth + 1, stats, policy, aggressive));
    if (value.length > maxItems) {
      stats.omittedArrayItems += value.length - maxItems;
      output.push(`[${value.length - maxItems} items omitted]`);
    }
    return output;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const maxKeys = aggressive
    ? Math.min(policy.canonicalMaxObjectKeys, 32)
    : policy.canonicalMaxObjectKeys;
  const output: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of entries.slice(0, maxKeys)) {
    output[entryKey] = compactUnknown(entryValue, entryKey, depth + 1, stats, policy, aggressive);
  }
  if (entries.length > maxKeys) {
    stats.omittedObjectKeys += entries.length - maxKeys;
    output.cafecodeOmittedKeyCount = entries.length - maxKeys;
  }
  return output;
}

function withCompactionMetadata(
  event: ProviderRuntimeEvent,
  originalEncodedBytes: number,
  sha256: string,
  stats: MutableCompactionStats,
): ProviderRuntimeEvent {
  return {
    ...event,
    compaction: {
      version: 1,
      originalEncodedBytes,
      compactedEncodedBytes: 0,
      sha256,
      truncatedStrings: stats.truncatedStrings,
      omittedArrayItems: stats.omittedArrayItems,
      omittedObjectKeys: stats.omittedObjectKeys,
      depthOmissions: stats.depthOmissions,
    },
  } as ProviderRuntimeEvent;
}

export function compactProviderRuntimeEvent(
  original: ProviderRuntimeEvent,
  policy: ProviderPipelinePolicy = PROVIDER_PIPELINE_POLICY,
): CompactProviderRuntimeEventResult {
  const originalJson = JSON.stringify(original);
  const originalEncodedBytes = utf8ByteLength(originalJson);
  if (isProviderAssistantCompletion(original)) {
    return compactAssistantCompletion(original, originalEncodedBytes, policy);
  }
  if (
    isProviderAssistantTextDelta(original) &&
    (originalEncodedBytes > policy.canonicalEventMaxBytes ||
      original.compaction !== undefined ||
      (original.payload.deltaTextStatus !== undefined && original.payload.delta.length > 0))
  ) {
    return compactAssistantTextDelta(original, originalEncodedBytes);
  }
  if (originalEncodedBytes <= policy.canonicalEventMaxBytes) {
    return {
      event: original,
      stats: {
        compacted: false,
        originalEncodedBytes,
        compactedEncodedBytes: originalEncodedBytes,
        sha256: null,
        truncatedStrings: 0,
        omittedArrayItems: 0,
        omittedObjectKeys: 0,
        depthOmissions: 0,
      },
    };
  }

  const sha256 = Crypto.createHash("sha256").update(originalJson, "utf8").digest("hex");
  let stats: MutableCompactionStats = {
    truncatedStrings: 0,
    omittedArrayItems: 0,
    omittedObjectKeys: 0,
    depthOmissions: 0,
  };
  let compacted = withCompactionMetadata(
    {
      ...original,
      payload: compactUnknown(original.payload, null, 0, stats, policy, false),
      ...(original.raw === undefined
        ? {}
        : {
            raw: {
              ...original.raw,
              payload: compactUnknown(original.raw.payload, null, 0, stats, policy, false),
            },
          }),
    } as ProviderRuntimeEvent,
    originalEncodedBytes,
    sha256,
    stats,
  );

  let compactedBytes = utf8ByteLength(JSON.stringify(compacted));
  if (compactedBytes > policy.canonicalEventMaxBytes) {
    stats = {
      truncatedStrings: 0,
      omittedArrayItems: 0,
      omittedObjectKeys: 0,
      depthOmissions: 0,
    };
    compacted = withCompactionMetadata(
      {
        ...original,
        payload: compactUnknown(original.payload, null, 0, stats, policy, true),
        ...(original.raw === undefined
          ? {}
          : {
              raw: {
                ...original.raw,
                payload: compactUnknown(original.raw.payload, null, 0, stats, policy, true),
              },
            }),
      } as ProviderRuntimeEvent,
      originalEncodedBytes,
      sha256,
      stats,
    );
    compactedBytes = utf8ByteLength(JSON.stringify(compacted));
  }
  if (compactedBytes > policy.canonicalEventMaxBytes) {
    throw new RangeError(
      `provider runtime event cannot be compacted below ${policy.canonicalEventMaxBytes} bytes`,
    );
  }

  // The byte count is part of the encoded event, so changing it can change its
  // own decimal width. Converge on the exact serialized value instead of
  // reporting the pre-metadata estimate.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    compacted = {
      ...compacted,
      compaction: {
        ...compacted.compaction,
        compactedEncodedBytes: compactedBytes,
      },
    } as ProviderRuntimeEvent;
    const nextBytes = utf8ByteLength(JSON.stringify(compacted));
    if (nextBytes === compactedBytes) break;
    compactedBytes = nextBytes;
  }
  if (compactedBytes > policy.canonicalEventMaxBytes) {
    throw new RangeError(
      `provider runtime event compaction metadata exceeds ${policy.canonicalEventMaxBytes} bytes`,
    );
  }

  return {
    event: compacted,
    stats: {
      compacted: true,
      originalEncodedBytes,
      compactedEncodedBytes: compactedBytes,
      sha256,
      ...stats,
    },
  };
}
