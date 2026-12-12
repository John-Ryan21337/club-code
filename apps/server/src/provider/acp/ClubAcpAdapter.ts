// @effect-diagnostics nodeBuiltinImport:off globalTimers:off

import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  EventId,
  RuntimeItemId,
  TurnId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeEventBase,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderSessionStartInput,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { ClubAcpConnection, ClubAcpConnectionError, acpObject } from "./ClubAcpConnection.ts";
import { ClubAcpProfileError, type ClubAcpLaunch } from "./ClubAcpProfiles.ts";

const MAX_SESSIONS = 16;
const MAX_TURN_CHARS = 1024 * 1024;
const MAX_TURN_UPDATES = 8_192;
const MAX_DELTA_CHARS = 8_192;
const STARTUP_TIMEOUT_MS = 35_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MODE_CONFIRMATION_TIMEOUT_MS = 1_000;
const PROMPT_TIMEOUT_MS = 20 * 60_000;
const CANCEL_TIMEOUT_MS = 3_000;
const STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
const NATIVE_HOME_ENVIRONMENT = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
];

interface AdapterConfig {
  readonly provider: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly launch: (input: ProviderSessionStartInput) => Promise<ClubAcpLaunch>;
}

interface ActiveTurn {
  readonly id: TurnId;
  readonly itemId: RuntimeItemId;
  readonly reasoningId: RuntimeItemId;
  readonly assistantText: string[];
  chars: number;
  updates: number;
  permissionReported: boolean;
  cancelTimer?: ReturnType<typeof setTimeout>;
}

interface SessionSlot {
  readonly threadId: ThreadId;
  readonly startupAbort: AbortController;
  readonly selection: ModelSelection | undefined;
  readonly setupUpdates: Map<string, unknown>;
  connection?: ClubAcpConnection;
  launch?: ClubAcpLaunch;
  session?: ProviderSession;
  nativeId?: string;
  nativeModel?: string;
  turn?: ActiveTurn;
  closing?: Promise<void>;
  observeSetupUpdates?: boolean;
  onSetupModeUpdate?: (update: unknown) => void;
  startupFailure?: string;
}

function nativeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    value === value.trim() &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  );
}

function scopeKey(
  input: ProviderSessionStartInput,
  cwd: string,
  launch: ClubAcpLaunch,
  accountScope: string | undefined,
): string {
  const home = NATIVE_HOME_ENVIRONMENT.map((key) => launch.environment[key] ?? null);
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.threadId,
        cwd,
        input.runtimeMode,
        launch.executable,
        home,
        accountScope ?? null,
      ]),
    )
    .digest("hex");
}

const nowIso = () => new Date().toISOString();

export const makeClubAcpAdapter = (config: AdapterConfig) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const slots = new Map<ThreadId, SessionSlot>();
    let disposed = false;

    const eventBase = (threadId: ThreadId): ProviderRuntimeEventBase => ({
      eventId: EventId.make(randomUUID()),
      provider: config.provider,
      providerInstanceId: config.instanceId,
      threadId,
      createdAt: nowIso(),
    });

    const emit = (event: ProviderRuntimeEvent) => {
      if (!disposed) Effect.runSync(Queue.offer(queue, event));
    };

    const validation = (operation: string, issue: string) =>
      new ProviderAdapterValidationError({
        provider: config.provider,
        operation,
        issue,
      });

    const sessionMissing = (threadId: ThreadId) =>
      new ProviderAdapterSessionNotFoundError({
        provider: config.provider,
        threadId,
      });

    const requestError = (method: string, error: unknown) =>
      new ProviderAdapterRequestError({
        provider: config.provider,
        method,
        detail:
          error instanceof ClubAcpConnectionError && error.rpcCode === -32000
            ? "Sign in through the installed provider CLI, then try again."
            : error instanceof ClubAcpConnectionError || error instanceof ClubAcpProfileError
              ? error.message
              : "The provider could not complete the ACP operation.",
      });

    const finishTurn = (slot: SessionSlot, stopReason: string, message?: string) => {
      const turn = slot.turn;
      const session = slot.session;
      if (!turn || !session) return;
      delete slot.turn;
      if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
      const { activeTurnId: _activeTurnId, ...idle } = session;
      slot.session = { ...idle, status: "ready", updatedAt: nowIso() };
      if (turn.assistantText.length > 0) {
        emit({
          ...eventBase(slot.threadId),
          turnId: turn.id,
          itemId: turn.itemId,
          type: "item.completed",
          payload: {
            itemType: "assistant_message",
            status: "completed",
            detail: turn.assistantText.join(""),
          },
        });
      }
      emit({
        ...eventBase(slot.threadId),
        turnId: turn.id,
        type: "turn.completed",
        payload: {
          state: stopReason === "cancelled" ? "interrupted" : message ? "failed" : "completed",
          stopReason,
          ...(message ? { errorMessage: message } : {}),
        },
      });
    };

    const release = (slot: SessionSlot, failure?: string): Promise<void> => {
      if (slot.closing) return slot.closing;
      const connection = slot.connection;
      const termination = connection?.close() ?? Promise.resolve(true);
      const remove = () => {
        if (slots.get(slot.threadId) === slot) slots.delete(slot.threadId);
      };
      slot.closing = termination.then((stopped) => {
        if (stopped) remove();
        else if (connection) void connection.whenExited().then(remove);
      });
      if (failure !== undefined) slot.startupFailure = failure;
      slot.startupAbort.abort();
      const cancelled = !failure || slot.turn?.cancelTimer !== undefined;
      finishTurn(slot, cancelled ? "cancelled" : "provider_error", cancelled ? undefined : failure);
      if (slot.session) {
        delete slot.session;
        emit({
          ...eventBase(slot.threadId),
          type: "session.exited",
          payload: failure
            ? { reason: failure, recoverable: true, exitKind: "error" }
            : { exitKind: "graceful" },
        });
      }
      return slot.closing;
    };

    const onUpdate = (slot: SessionSlot, params: unknown) => {
      const envelope = acpObject(params);
      if (!slot.nativeId || envelope?.sessionId !== slot.nativeId || slot.closing) return;
      const update = acpObject(envelope.update);
      if (!update) return;
      if (!slot.session) {
        if (
          slot.observeSetupUpdates &&
          (update.sessionUpdate === "current_mode_update" ||
            update.sessionUpdate === "config_option_update")
        ) {
          slot.setupUpdates.set(update.sessionUpdate, update);
          if (update.sessionUpdate === "current_mode_update") slot.onSetupModeUpdate?.(update);
        }
        return;
      }
      try {
        slot.launch?.validateSessionUpdate?.(update);
      } catch (error) {
        slot.connection?.fail(requestError("session/update", error).detail);
        return;
      }
      const turn = slot.turn;
      if (!turn) return; // ACP replay/setup must never become a new Club turn.
      if (++turn.updates > MAX_TURN_UPDATES) {
        slot.connection?.fail("The provider exceeded the ACP turn update limit.");
        return;
      }
      const assistant = update.sessionUpdate === "agent_message_chunk";
      if (!assistant && update.sessionUpdate !== "agent_thought_chunk") return;
      const content = acpObject(update.content);
      if (content?.type !== "text" || typeof content.text !== "string" || content.text.length === 0)
        return;
      turn.chars += content.text.length;
      if (turn.chars > MAX_TURN_CHARS) {
        slot.connection?.fail("The provider exceeded the ACP turn text limit.");
        return;
      }
      if (assistant) turn.assistantText.push(content.text);
      let offset = 0;
      while (offset < content.text.length) {
        let end = Math.min(offset + MAX_DELTA_CHARS, content.text.length);
        const next = content.text.charCodeAt(end);
        if (next >= 0xdc00 && next <= 0xdfff) end--;
        emit({
          ...eventBase(slot.threadId),
          turnId: turn.id,
          itemId: assistant ? turn.itemId : turn.reasoningId,
          type: "content.delta",
          payload: {
            streamKind: assistant ? "assistant_text" : "reasoning_text",
            delta: content.text.slice(offset, end),
          },
        });
        offset = end;
      }
    };

    const onPermissionDenied = (slot: SessionSlot, params: unknown) => {
      const turn = slot.turn;
      if (
        !turn ||
        !slot.nativeId ||
        acpObject(params)?.sessionId !== slot.nativeId ||
        turn.permissionReported
      )
        return;
      turn.permissionReported = true;
      emit({
        ...eventBase(slot.threadId),
        type: "runtime.warning",
        turnId: turn.id,
        payload: { message: "Club denied a permission request from this ACP provider." },
      });
    };

    const start = async (input: ProviderSessionStartInput, cwd: string, signal: AbortSignal) => {
      const previous = slots.get(input.threadId);
      if (previous?.closing) {
        await previous.closing;
        if (slots.get(input.threadId) === previous) {
          throw new ClubAcpConnectionError(
            "The previous ACP process for this thread has not exited yet.",
          );
        }
      }
      signal.throwIfAborted();
      if (disposed || slots.has(input.threadId) || slots.size >= MAX_SESSIONS) {
        throw new ClubAcpConnectionError(
          "This ACP session is already active or the provider session limit was reached.",
        );
      }
      const slot: SessionSlot = {
        threadId: input.threadId,
        startupAbort: new AbortController(),
        selection: input.modelSelection,
        setupUpdates: new Map(),
      };
      slots.set(slot.threadId, slot);
      const startup = AbortSignal.any([
        signal,
        slot.startupAbort.signal,
        AbortSignal.timeout(STARTUP_TIMEOUT_MS),
      ]);
      let abort!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        abort = () =>
          reject(
            new ClubAcpConnectionError(
              slot.startupFailure ?? "The ACP session start was cancelled or timed out.",
            ),
          );
        startup.addEventListener("abort", abort, { once: true });
      });

      const configure = async () => {
        const launch = await config.launch(input);
        const nativeCwd = await realpath(cwd);
        startup.throwIfAborted();
        slot.launch = launch;
        const connection = new ClubAcpConnection(launch, nativeCwd, {
          update: (params) => onUpdate(slot, params),
          permissionDenied: (params) => onPermissionDenied(slot, params),
          failed: (error) => {
            void release(slot, error.message);
          },
        });
        slot.connection = connection;
        const request = (method: string, params: object) => {
          // Mode changes must be observed after the request is sent. A provider
          // can send its exact-session update before or after the empty ACK.
          if (method === "session/set_mode") slot.setupUpdates.delete("current_mode_update");
          return connection.request(method, params, REQUEST_TIMEOUT_MS, (_result, error) => {
            if (!error && method === "session/set_config_option")
              slot.setupUpdates.delete("config_option_update");
          });
        };
        const waitForModeUpdate = () => {
          const observed = slot.setupUpdates.get("current_mode_update");
          if (observed !== undefined || startup.aborted) return Promise.resolve(observed);
          return new Promise<unknown>((resolve) => {
            const finish = (update?: unknown) => {
              clearTimeout(timer);
              startup.removeEventListener("abort", aborted);
              delete slot.onSetupModeUpdate;
              resolve(update);
            };
            const aborted = () => finish();
            const timer = setTimeout(finish, MODE_CONFIRMATION_TIMEOUT_MS);
            startup.addEventListener("abort", aborted, { once: true });
            slot.onSetupModeUpdate = finish;
          });
        };
        const initialized = acpObject(
          await request("initialize", {
            protocolVersion: 1,
            clientInfo: { name: "club-code", version: "1" },
            clientCapabilities: {
              ...launch.clientCapabilities,
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          }),
        );
        if (initialized?.protocolVersion !== 1)
          throw new ClubAcpConnectionError("The provider does not support ACP protocol version 1.");
        const identity = await launch.prepareSession?.(initialized, request);
        const scope = scopeKey(input, nativeCwd, launch, identity?.accountScope);
        const capabilities = acpObject(initialized.agentCapabilities);
        const canLoad = capabilities?.loadSession === true;
        const resumeCapability = acpObject(capabilities?.sessionCapabilities)?.resume;
        const canResume = acpObject(resumeCapability) !== undefined;
        const canContinue =
          config.provider === "axiom" && !!identity?.accountScope && (canLoad || canResume);
        const cursor = acpObject(input.resumeCursor);
        const params = { cwd: nativeCwd, mcpServers: [] };
        if (input.resumeCursor !== undefined) {
          if (
            !cursor ||
            cursor.version !== 1 ||
            cursor.provider !== config.provider ||
            cursor.instanceId !== config.instanceId ||
            cursor.scope !== scope ||
            !nativeId(cursor.sessionId) ||
            !canContinue
          ) {
            throw new ClubAcpConnectionError(
              "This ACP conversation cannot resume with the current provider, account, or workspace.",
            );
          }
          slot.nativeId = cursor.sessionId;
        }
        const existingId = slot.nativeId;
        const method = existingId ? (canResume ? "session/resume" : "session/load") : "session/new";
        const setup = acpObject(
          await connection.request(
            method,
            existingId ? { ...params, sessionId: existingId } : params,
            REQUEST_TIMEOUT_MS,
            (response, error) => {
              const responseId = acpObject(response)?.sessionId;
              if (!error && (existingId || nativeId(responseId))) {
                slot.nativeId = existingId ?? (responseId as string);
                slot.observeSetupUpdates = true;
              }
            },
          ),
        );
        const sessionId = existingId ?? setup?.sessionId;
        if (
          !setup ||
          !nativeId(sessionId) ||
          (existingId && "sessionId" in setup && setup.sessionId !== existingId)
        ) {
          throw new ClubAcpConnectionError(
            "The provider did not confirm the expected ACP session.",
          );
        }
        slot.nativeId = sessionId;
        const selectedModel = await launch.applySelection(
          sessionId,
          setup,
          input.modelSelection,
          request,
          waitForModeUpdate,
        );
        if (selectedModel !== undefined && nativeId(selectedModel))
          slot.nativeModel = selectedModel;
        // Gemini's configuration ACK already verifies the mode. Observe queued
        // configuration updates before reporting the session ready.
        if (config.provider === "gemini") await delay(100, undefined, { signal: startup });
        for (const update of slot.setupUpdates.values()) launch.validateSessionUpdate?.(update);
        slot.setupUpdates.clear();
        startup.throwIfAborted();
        const timestamp = nowIso();
        const model = input.modelSelection?.model ?? slot.nativeModel;
        const session: ProviderSession = {
          provider: config.provider,
          providerInstanceId: config.instanceId,
          threadId: input.threadId,
          runtimeMode: input.runtimeMode,
          cwd,
          status: "ready",
          createdAt: timestamp,
          updatedAt: timestamp,
          ...(model ? { model } : {}),
          ...(canContinue
            ? {
                resumeCursor: {
                  version: 1,
                  provider: config.provider,
                  instanceId: config.instanceId,
                  scope,
                  sessionId,
                },
              }
            : {}),
        };
        slot.session = session;
        emit({ ...eventBase(slot.threadId), type: "session.started", payload: {} });
        return session;
      };

      try {
        return await Promise.race([configure(), cancelled]);
      } catch (error) {
        await release(slot);
        throw error;
      } finally {
        startup.removeEventListener("abort", abort);
      }
    };

    const startSession: ProviderAdapterShape<ProviderAdapterError>["startSession"] = (input) => {
      const { cwd } = input;
      if (
        !config.enabled ||
        (input.provider !== undefined && input.provider !== config.provider) ||
        input.providerInstanceId !== config.instanceId ||
        (input.modelSelection !== undefined &&
          input.modelSelection.instanceId !== config.instanceId)
      ) {
        return Effect.fail(
          validation("startSession", "Choose the enabled ACP provider instance for this thread."),
        );
      }
      if (
        !cwd ||
        !isAbsolute(cwd) ||
        input.additionalDirectories?.length ||
        input.runtimeMode !== "approval-required" ||
        input.sandboxMode === "danger-full-access" ||
        input.approvalPolicy === "never" ||
        (input.interactionMode !== undefined && input.interactionMode !== "default")
      ) {
        return Effect.fail(
          validation(
            "startSession",
            "ACP needs one absolute workspace and the approval-required mode.",
          ),
        );
      }
      if (input.resumeCursor !== undefined && config.provider !== "axiom") {
        return Effect.fail(
          validation("startSession", "This ACP provider cannot resume a previous process session."),
        );
      }
      return Effect.tryPromise({
        try: (signal) => start(input, cwd, signal),
        catch: (error) => requestError("startSession", error),
      });
    };

    const sendTurn = (input: ProviderSendTurnInput) =>
      Effect.gen(function* () {
        const slot = slots.get(input.threadId);
        if (!slot?.session || !slot.connection || !slot.nativeId || slot.closing)
          return yield* sessionMissing(input.threadId);
        if (slot.turn)
          return yield* validation("sendTurn", "Wait for the active ACP turn to finish.");
        if (
          !input.input ||
          input.attachments?.length ||
          (input.interactionMode !== undefined && input.interactionMode !== "default")
        ) {
          return yield* validation(
            "sendTurn",
            "This ACP connection supports text prompts in the default interaction mode.",
          );
        }
        const selection = input.modelSelection;
        if (
          selection &&
          (selection.instanceId !== config.instanceId ||
            selection.model !== slot.session.model ||
            !Equal.equals(selection.options, slot.selection?.options))
        ) {
          return yield* validation(
            "sendTurn",
            "Start an ACP session with the selected model and options first.",
          );
        }
        try {
          slot.launch?.validatePrompt(input.input);
        } catch (error) {
          return yield* requestError("session/prompt", error);
        }
        const turn: ActiveTurn = {
          id: TurnId.make(randomUUID()),
          itemId: RuntimeItemId.make(randomUUID()),
          reasoningId: RuntimeItemId.make(randomUUID()),
          assistantText: [],
          chars: 0,
          updates: 0,
          permissionReported: false,
        };
        const connection = slot.connection;
        slot.turn = turn;
        slot.session = {
          ...slot.session,
          status: "running",
          activeTurnId: turn.id,
          updatedAt: nowIso(),
        };
        emit({
          ...eventBase(input.threadId),
          type: "turn.started",
          turnId: turn.id,
          payload: slot.nativeModel ? { model: slot.nativeModel } : {},
        });
        // The ACP response is the turn boundary. Clear the active turn before the
        // decoder can dispatch any subsequent lines from the same stdout chunk.
        void connection
          .request(
            "session/prompt",
            {
              sessionId: slot.nativeId,
              prompt: [{ type: "text", text: input.input }],
            },
            PROMPT_TIMEOUT_MS,
            (response, error) => {
              if (error) {
                const message = requestError("session/prompt", error).detail;
                finishTurn(slot, "provider_error", message);
                return;
              }
              const stopReason = acpObject(response)?.stopReason;
              if (typeof stopReason !== "string" || !STOP_REASONS.has(stopReason)) {
                connection.fail("The provider did not confirm an ACP turn outcome.");
                return;
              }
              finishTurn(slot, stopReason);
            },
          )
          .catch(() => {
            /* Connection failures and native responses settle the turn. */
          });
        return {
          threadId: input.threadId,
          turnId: turn.id,
          resumeCursor: slot.session?.resumeCursor,
        };
      });

    const interruptTurn: ProviderAdapterShape<ProviderAdapterError>["interruptTurn"] = (
      threadId,
      turnId,
    ) =>
      Effect.gen(function* () {
        const slot = slots.get(threadId);
        if (!slot?.session || !slot.connection || !slot.nativeId || slot.closing)
          return yield* sessionMissing(threadId);
        const turn = slot.turn;
        if (!turn || (turnId !== undefined && turn.id !== turnId) || turn.cancelTimer !== undefined)
          return;
        const connection = slot.connection;
        try {
          connection.notify("session/cancel", { sessionId: slot.nativeId });
        } catch (error) {
          return yield* requestError("session/cancel", error);
        }
        turn.cancelTimer = setTimeout(
          () => connection.fail("The provider did not confirm ACP cancellation."),
          CANCEL_TIMEOUT_MS,
        );
      });

    const unsupported = (operation: string) =>
      Effect.fail(
        validation(operation, "This operation is unavailable through this ACP connection."),
      );
    const stopAll = () =>
      Effect.promise(async () => {
        await Promise.all([...slots.values()].map((slot) => release(slot)));
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
      }).pipe(Effect.andThen(stopAll()), Effect.andThen(Queue.shutdown(queue))),
    );

    return {
      provider: config.provider,
      capabilities: { sessionModelSwitch: "unsupported", liveSteer: "unsupported" },
      startSession,
      sendTurn,
      steerTurn: () => unsupported("steerTurn"),
      interruptTurn,
      respondToRequest: () => unsupported("respondToRequest"),
      respondToUserInput: () => unsupported("respondToUserInput"),
      stopSession: (threadId) =>
        Effect.promise(async () => {
          const slot = slots.get(threadId);
          if (slot) await release(slot);
        }),
      listSessions: () =>
        Effect.sync(() =>
          [...slots.values()].flatMap((slot) => (slot.session ? [slot.session] : [])),
        ),
      hasSession: (threadId) => Effect.sync(() => slots.get(threadId)?.session !== undefined),
      readThread: () => unsupported("readThread"),
      rollbackThread: () => unsupported("rollbackThread"),
      stopAll,
      streamEvents: Stream.fromQueue(queue),
    } satisfies ProviderAdapterShape<ProviderAdapterError>;
  });
