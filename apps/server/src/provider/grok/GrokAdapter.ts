// @effect-diagnostics nodeBuiltinImport:off
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";

import {
  EventId,
  ProviderDriverKind,
  RuntimeItemId,
  TurnId,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeEventBase,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderSessionStartInput,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { grokRequestBody, requestGrokText, type GrokMessage } from "./GrokResponses.ts";

const provider = ProviderDriverKind.make("grokApi");
const MAX_SESSIONS = 16;
const MAX_HISTORY_MESSAGES = 24;
const MAX_INPUT_BYTES = 32 * 1024;
const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_QUEUED_EVENTS = 8192;
const TURN_TIMEOUT_MS = 3 * 60_000;
const CONSENT_ERROR = "Enable paid usage and configure an xAI API key in Settings.";
const UNCERTAIN_ERROR =
  "xAI did not confirm the response. Check the conversation before sending again.";

interface AdapterConfig {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly model: string;
  readonly resolveKey: () => Promise<string | undefined>;
  readonly fetch?: typeof globalThis.fetch;
}

interface ActiveTurn {
  readonly id: TurnId;
  readonly itemId: RuntimeItemId;
  readonly controller: AbortController;
}

interface Slot {
  session: ProviderSession;
  readonly keyFingerprint: string;
  readonly history: GrokMessage[];
  preparing: boolean;
  turn?: ActiveTurn;
}

const nowIso = () => new Date().toISOString();

export const makeGrokAdapter = (config: AdapterConfig) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const slots = new Map<ThreadId, Slot>();
    const starting = new Map<ThreadId, object>();
    const salt = randomBytes(32);
    const fingerprint = (value: string) => createHmac("sha256", salt).update(value).digest("hex");
    let disposed = false;

    const validation = (operation: string, issue: string) =>
      new ProviderAdapterValidationError({ provider, operation, issue });
    const sessionMissing = (threadId: ThreadId) =>
      new ProviderAdapterSessionNotFoundError({ provider, threadId });
    const waitForQueue = (operation: string) =>
      validation(operation, "Wait for Club Code to finish processing provider events.");
    const selectionMatches = (selection: ModelSelection | undefined) =>
      !selection ||
      (selection.instanceId === config.instanceId &&
        selection.model === config.model &&
        !selection.options?.length);
    const eventBase = (threadId: ThreadId): ProviderRuntimeEventBase => ({
      eventId: EventId.make(randomUUID()),
      provider,
      providerInstanceId: config.instanceId,
      threadId,
      createdAt: nowIso(),
    });
    const emit = (event: ProviderRuntimeEvent) => {
      if (!disposed) Queue.offerUnsafe(queue, event);
    };

    const resolveKey = (operation: string) =>
      Effect.tryPromise({
        try: () => config.resolveKey(),
        catch: () => validation(operation, CONSENT_ERROR),
      }).pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => Effect.fail(validation(operation, CONSENT_ERROR)),
        }),
        Effect.filterOrFail(
          (key): key is string => typeof key === "string" && /^[!-~]{1,512}$/u.test(key),
          () => validation(operation, CONSENT_ERROR),
        ),
      );

    const release = (threadId: ThreadId, outcome?: "cancelled" | "provider_error") => {
      starting.delete(threadId);
      const slot = slots.get(threadId);
      if (!slot) return;
      slots.delete(threadId);
      slot.history.length = 0;
      if (slot.turn) {
        slot.turn.controller.abort();
        emit({
          ...eventBase(threadId),
          turnId: slot.turn.id,
          type: "turn.completed",
          payload:
            outcome === "provider_error"
              ? { state: "failed", stopReason: "provider_error", errorMessage: UNCERTAIN_ERROR }
              : { state: "interrupted", stopReason: "cancelled" },
        });
        delete slot.turn;
      }
      emit({
        ...eventBase(threadId),
        type: "session.exited",
        payload:
          outcome === "provider_error"
            ? { reason: UNCERTAIN_ERROR, recoverable: false, exitKind: "error" }
            : { exitKind: "graceful" },
      });
    };

    const startSession = (input: ProviderSessionStartInput) =>
      Effect.gen(function* () {
        if (
          disposed ||
          !config.enabled ||
          !/^grok-[a-zA-Z0-9._-]{1,120}$/u.test(config.model) ||
          (input.provider !== undefined && input.provider !== provider) ||
          (input.providerInstanceId !== undefined &&
            input.providerInstanceId !== config.instanceId) ||
          !selectionMatches(input.modelSelection)
        )
          return yield* validation(
            "startSession",
            "Select the enabled Grok API provider instance and its configured model.",
          );
        if (
          input.runtimeMode !== "approval-required" ||
          (input.interactionMode ?? "default") !== "default" ||
          input.additionalDirectories?.length ||
          input.sandboxMode !== undefined ||
          (input.approvalPolicy !== undefined && input.approvalPolicy !== "on-request")
        )
          return yield* validation(
            "startSession",
            "Select Supervised chat for Grok API. It supports text only.",
          );
        if (input.resumeCursor != null)
          return yield* validation(
            "startSession",
            "Start a new Grok API chat. It cannot load a saved provider session.",
          );
        if (Queue.sizeUnsafe(queue) >= MAX_QUEUED_EVENTS)
          return yield* waitForQueue("startSession");
        const previous = slots.get(input.threadId);
        if (
          starting.has(input.threadId) ||
          (previous && (previous.preparing || previous.turn || previous.session.cwd === input.cwd))
        ) {
          return yield* validation("startSession", "This thread already has a Grok API session.");
        }
        if (!previous && slots.size + starting.size >= MAX_SESSIONS) {
          return yield* validation("startSession", "Close a Grok API chat before opening another.");
        }
        const reservation = {};
        starting.set(input.threadId, reservation);
        return yield* Effect.gen(function* () {
          const key = yield* resolveKey("startSession");
          if (disposed || starting.get(input.threadId) !== reservation)
            return yield* sessionMissing(input.threadId);
          const keyFingerprint = fingerprint(key);
          if (previous && previous.keyFingerprint !== keyFingerprint) {
            release(input.threadId);
            return yield* validation(
              "startSession",
              "The xAI API key changed. Start a new Grok API chat.",
            );
          }
          if (previous) previous.history.length = 0;
          const now = nowIso();
          const session: ProviderSession = {
            threadId: input.threadId,
            provider,
            providerInstanceId: config.instanceId,
            model: config.model,
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
            runtimeMode: input.runtimeMode,
            status: "ready",
            createdAt: now,
            updatedAt: now,
          };
          slots.set(input.threadId, {
            session,
            keyFingerprint,
            history: [],
            preparing: false,
          });
          emit({ ...eventBase(input.threadId), type: "session.started", payload: {} });
          return session;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (starting.get(input.threadId) === reservation) starting.delete(input.threadId);
            }),
          ),
        );
      });

    const sendTurn = (input: ProviderSendTurnInput) =>
      Effect.gen(function* () {
        const { threadId } = input;
        const slot = slots.get(threadId);
        if (!slot || disposed) return yield* sessionMissing(threadId);
        if (starting.has(threadId) || slot.preparing || slot.turn)
          return yield* validation("sendTurn", "Wait for the active Grok API turn to finish.");
        if (Queue.sizeUnsafe(queue) >= MAX_QUEUED_EVENTS) return yield* waitForQueue("sendTurn");
        if (
          !input.input?.trim() ||
          Buffer.byteLength(input.input) > MAX_INPUT_BYTES ||
          input.attachments?.length ||
          (input.interactionMode ?? "default") !== "default"
        ) {
          return yield* validation(
            "sendTurn",
            "Send a text message of at most 32 KiB in Chat mode.",
          );
        }
        if (!selectionMatches(input.modelSelection))
          return yield* validation(
            "sendTurn",
            "Use the model configured for this Grok API instance.",
          );
        const user: GrokMessage = { role: "user", content: input.input };
        const body = grokRequestBody(config.model, [...slot.history, user]);
        if (
          slot.history.length >= MAX_HISTORY_MESSAGES ||
          Buffer.byteLength(body) > MAX_REQUEST_BYTES
        ) {
          return yield* validation(
            "sendTurn",
            "This Grok API chat reached its history limit. Start a new chat.",
          );
        }
        slot.preparing = true;
        return yield* Effect.gen(function* () {
          const key = yield* resolveKey("sendTurn").pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                if (slots.get(threadId) === slot) release(threadId);
              }),
            ),
          );
          if (slots.get(threadId) !== slot || disposed) return yield* sessionMissing(threadId);
          if (fingerprint(key) !== slot.keyFingerprint) {
            release(threadId);
            return yield* validation(
              "sendTurn",
              "The xAI API key changed. Start a new Grok API chat.",
            );
          }
          if (user.content.includes(key)) {
            return yield* validation(
              "sendTurn",
              "Remove the xAI API key from the message before sending it.",
            );
          }
          const turn: ActiveTurn = {
            id: TurnId.make(randomUUID()),
            itemId: RuntimeItemId.make(randomUUID()),
            controller: new AbortController(),
          };
          slot.turn = turn;
          slot.session = {
            ...slot.session,
            status: "running",
            activeTurnId: turn.id,
            updatedAt: nowIso(),
          };
          emit({
            ...eventBase(threadId),
            turnId: turn.id,
            type: "turn.started",
            payload: { model: config.model },
          });
          const signal = AbortSignal.any([
            turn.controller.signal,
            AbortSignal.timeout(TURN_TIMEOUT_MS),
          ]);
          void requestGrokText({
            fetch: config.fetch ?? globalThis.fetch,
            key,
            body,
            signal,
            onDelta: (delta) => {
              if (slot.turn !== turn || signal.aborted) return;
              emit({
                ...eventBase(threadId),
                turnId: turn.id,
                itemId: turn.itemId,
                type: "content.delta",
                payload: { streamKind: "assistant_text", delta },
              });
            },
          })
            .then((text) => {
              if (slots.get(threadId) !== slot || slot.turn !== turn) return;
              if (signal.aborted) {
                release(threadId, "provider_error");
                return;
              }
              delete slot.turn;
              const { activeTurnId: _activeTurnId, ...idle } = slot.session;
              slot.session = { ...idle, status: "ready", updatedAt: nowIso() };
              slot.history.push(user, { role: "assistant", content: text });
              emit({
                ...eventBase(threadId),
                turnId: turn.id,
                itemId: turn.itemId,
                type: "item.completed",
                payload: { itemType: "assistant_message", status: "completed", detail: text },
              });
              emit({
                ...eventBase(threadId),
                turnId: turn.id,
                type: "turn.completed",
                payload: { state: "completed", stopReason: "end_turn" },
              });
            })
            .catch(() => {
              if (slots.get(threadId) === slot && slot.turn === turn)
                release(threadId, "provider_error");
            });
          return { threadId, turnId: turn.id };
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              slot.preparing = false;
            }),
          ),
        );
      });

    const stopAll = () =>
      Effect.sync(() => {
        starting.clear();
        for (const threadId of slots.keys()) release(threadId);
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
        salt.fill(0);
      }).pipe(Effect.andThen(stopAll()), Effect.andThen(Queue.shutdown(queue))),
    );
    const unsupported = (operation: string) =>
      Effect.fail(validation(operation, "Grok API supports text chat only."));

    return {
      provider,
      capabilities: { sessionModelSwitch: "unsupported", liveSteer: "unsupported" },
      startSession,
      sendTurn,
      steerTurn: () => unsupported("steerTurn"),
      interruptTurn: (threadId: ThreadId, turnId?: TurnId) =>
        Effect.sync(() => {
          if (turnId !== undefined && slots.get(threadId)?.turn?.id === turnId)
            release(threadId, "cancelled");
        }),
      respondToRequest: () => unsupported("respondToRequest"),
      respondToUserInput: () => unsupported("respondToUserInput"),
      stopSession: (threadId) => Effect.sync(() => release(threadId)),
      listSessions: () => Effect.sync(() => [...slots.values()].map(({ session }) => session)),
      hasSession: (threadId) => Effect.sync(() => slots.has(threadId)),
      readThread: () => unsupported("readThread"),
      rollbackThread: () => unsupported("rollbackThread"),
      stopAll,
      streamEvents: Stream.fromQueue(queue),
    } satisfies ProviderAdapterShape<ProviderAdapterError>;
  });
