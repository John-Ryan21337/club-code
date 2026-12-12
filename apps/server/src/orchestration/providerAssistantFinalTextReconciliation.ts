import {
  MessageId,
  type OrchestrationMessage,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ThreadId,
  type TurnId,
} from "@cafecode/contracts";

import {
  assistantCompletionTextFromRuntimeEvent,
  nativeCodexAssistantCompletionProof,
} from "./providerAssistantCompletionText.ts";

// Lost deltas can remove arbitrary runs of code units. Preserve every surviving
// code unit in order, including whitespace and supplementary characters.
export function canRestoreAssistantText(observed: string, finalText: string): boolean {
  if (observed.length > finalText.length) return false;
  let next = 0;
  for (let index = 0; index < finalText.length && next < observed.length; index++) {
    if (finalText.charCodeAt(index) === observed.charCodeAt(next)) next++;
  }
  return next === observed.length;
}

export function hasSplitAssistantSegments(
  messages: ReadonlyArray<Pick<OrchestrationMessage, "id" | "turnId" | "role">>,
  turnId: TurnId,
  messageId: MessageId,
): boolean {
  return messages.some(
    (message) =>
      message.turnId === turnId &&
      message.role === "assistant" &&
      message.id.startsWith(`${messageId}:segment:`),
  );
}

/** The caller must independently bind the historical turn to the provider instance. */
export function selectHistoricalAssistantFinalText(input: {
  readonly event: ProviderRuntimeEvent;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly message:
    | Pick<OrchestrationMessage, "id" | "turnId" | "role" | "streaming" | "text">
    | undefined;
  readonly hasSplitSegments: boolean;
}): { readonly messageId: MessageId; readonly finalText: string } | undefined {
  const { event, message } = input;
  if (
    event.threadId !== input.threadId ||
    event.turnId !== input.turnId ||
    event.provider !== input.provider ||
    event.providerInstanceId !== input.providerInstanceId ||
    event.providerRefs?.childProviderThreadId !== undefined ||
    input.hasSplitSegments
  ) {
    return undefined;
  }

  const proof = nativeCodexAssistantCompletionProof(event);
  const finalText = assistantCompletionTextFromRuntimeEvent(event);
  if (proof?.phase !== "final_answer" || finalText === undefined) return undefined;

  const messageId = MessageId.make(`assistant:${proof.itemId}`);
  if (
    message !== undefined &&
    (message.id !== messageId ||
      message.role !== "assistant" ||
      message.turnId !== input.turnId ||
      (message.text === finalText && !message.streaming) ||
      !canRestoreAssistantText(message.text, finalText))
  ) {
    return undefined;
  }

  return { messageId, finalText };
}
