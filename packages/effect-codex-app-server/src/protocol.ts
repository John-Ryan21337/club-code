import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as NodeBuffer from "node:buffer";

import * as CodexError from "./errors.ts";
import { JsonRpcId, JsonRpcResponseEnvelope } from "./_internal/shared.ts";
const isJsonRpcId = Schema.is(JsonRpcId);
const isJsonRpcResponseEnvelope = Schema.is(JsonRpcResponseEnvelope);
const isCodexAppServerError = Schema.is(CodexError.CodexAppServerError);

const RAW_INCOMING_NOTIFICATION_QUEUE_CAPACITY = 2_048;
const RAW_INCOMING_REQUEST_QUEUE_CAPACITY = 256;
const MAX_PROTOCOL_DIAGNOSTIC_LENGTH = 8_000;
/**
 * A newline-delimited protocol cannot leave one line unbounded: without a
 * ceiling the reader keeps retaining peer-controlled text until the process
 * runs out of memory, because JSON decoding (and therefore any schema limit)
 * only runs once the line terminator arrives.
 *
 * Club Code deliberately sits far above upstream Cafe Code's 64 MiB ceiling.
 * The operator's real `thread/resume` and `thread/read(includeTurns)` responses
 * for long-lived threads exceed 64 MiB - a 95,153,363-character single line was
 * observed in production - so a 64 MiB cap would reject working threads. This
 * value keeps a finite memory bound while leaving those threads readable, and
 * callers with a stricter boundary can lower it per client.
 */
// V8 cannot materialize a string longer than `MAX_STRING_LENGTH` code units, and
// a line is joined into one string once its terminator arrives. UTF-8 bytes are
// never fewer than UTF-16 code units, so clamping the byte cap to that limit
// guarantees the typed error fires before `parts.join` could throw a RangeError
// defect that would bypass the protocol's termination path.
export const MAX_CODEX_APP_SERVER_INCOMING_LINE_BYTES = NodeBuffer.constants.MAX_STRING_LENGTH;
export const DEFAULT_CODEX_APP_SERVER_MAX_INCOMING_LINE_BYTES = Math.min(
  512 * 1024 * 1024,
  MAX_CODEX_APP_SERVER_INCOMING_LINE_BYTES,
);

export interface CodexAppServerProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface CodexAppServerIncomingNotification {
  readonly method: string;
  readonly params?: unknown;
  /**
   * Unix timestamp supplied by Codex app-server when it emitted the
   * notification. Codex added this optional envelope field after stable 0.144.5 so
   * clients can distinguish provider latency from transport/consumer lag.
   * Keeping it optional preserves compatibility with older app-server builds.
   */
  readonly emittedAtMs?: number;
}

export interface CodexAppServerIncomingRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: unknown;
}

export interface CodexAppServerPatchedProtocolOptions {
  readonly stdio: Stdio.Stdio;
  /** Lossless mode requires a continuous consumer, owned by the protocol scope. */
  readonly losslessNotifications?: boolean;
  /** Stop pulling stdout when all lossless notification credits are held. */
  readonly notificationQueueCapacity?: number;
  /** Fail an unconfirmed request after this much continuous notification backpressure. */
  readonly notificationPressureTimeoutMs?: number;
  /**
   * Maximum UTF-8 byte length of one newline-delimited app-server message.
   * Values that are not safe integers >= 1 fall back to
   * {@link DEFAULT_CODEX_APP_SERVER_MAX_INCOMING_LINE_BYTES}.
   */
  readonly maxIncomingLineBytes?: number;
  readonly terminationError?: Effect.Effect<CodexError.CodexAppServerError>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: CodexAppServerProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onNotification?: (
    notification: CodexAppServerIncomingNotification,
  ) => Effect.Effect<void, never>;
  readonly onRequest?: (
    request: CodexAppServerIncomingRequest,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly onTermination?: (error: CodexError.CodexAppServerError) => Effect.Effect<void, never>;
}

export interface CodexAppServerPatchedProtocol {
  readonly incomingNotifications: Stream.Stream<CodexAppServerIncomingNotification>;
  readonly incomingRequests: Stream.Stream<CodexAppServerIncomingRequest>;
  readonly request: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly notify: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respond: (
    requestId: string | number,
    result: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respondError: (
    requestId: string | number,
    error: CodexError.CodexAppServerRequestError,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Incremental JSONL line assembly for the app-server stdout stream.
 *
 * A single `thread/resume` or `thread/read(includeTurns)` response for a
 * long-lived thread can be hundreds of megabytes on one line. The previous
 * implementation concatenated every chunk into one string and re-split the
 * whole accumulated buffer on each chunk, which is quadratic in the message
 * size and froze the provider daemon event loop for tens of seconds (long
 * enough for the desktop watchdog to kill the daemon). This buffer only scans
 * the newly arrived chunk for newlines and joins the pending parts once, when a
 * line terminator is actually seen.
 *
 * Assembly is also bounded: `maxBytes` caps the UTF-8 length of one line, so a
 * runaway or hostile peer cannot make the reader retain memory without limit
 * while it waits for a terminator that never arrives.
 */
export interface IncomingLineBuffer {
  parts: Array<string>;
  pendingLength: number;
  /**
   * UTF-8 byte length of the retained `parts`. It is accumulated per appended
   * segment and never recomputed from the joined line, so enforcing the byte
   * cap stays linear in the number of bytes read.
   */
  pendingBytes: number;
  /**
   * Set after an over-limit line was dropped. Everything up to the next line
   * terminator is discarded so the reader resynchronizes on a real line
   * boundary instead of emitting a truncated fragment as if it were a message.
   */
  discarding: boolean;
  /** Resolved UTF-8 byte ceiling for one line. */
  readonly maxBytes: number;
}

export type IncomingLineResult =
  | { readonly ok: true; readonly lines: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly error: CodexError.CodexAppServerIncomingMessageTooLargeError;
      /**
       * Lines that completed inside the same chunk before or after the
       * over-limit one. The stdin protocol reader ignores them because it
       * terminates the stream; a keep-going reader such as stderr still gets
       * every valid neighbour instead of losing them with the dropped line.
       */
      readonly lines: ReadonlyArray<string>;
    };

export type IncomingLineFlushResult =
  | { readonly ok: true; readonly line: string }
  | {
      readonly ok: false;
      readonly error: CodexError.CodexAppServerIncomingMessageTooLargeError;
    };

export function resolveMaxIncomingLineBytes(maxIncomingLineBytes?: number): number {
  return maxIncomingLineBytes !== undefined &&
    Number.isSafeInteger(maxIncomingLineBytes) &&
    maxIncomingLineBytes >= 1
    ? Math.min(maxIncomingLineBytes, MAX_CODEX_APP_SERVER_INCOMING_LINE_BYTES)
    : DEFAULT_CODEX_APP_SERVER_MAX_INCOMING_LINE_BYTES;
}

export function makeIncomingLineBuffer(maxIncomingLineBytes?: number): IncomingLineBuffer {
  return {
    parts: [],
    pendingLength: 0,
    pendingBytes: 0,
    discarding: false,
    maxBytes: resolveMaxIncomingLineBytes(maxIncomingLineBytes),
  };
}

const NO_INCOMING_LINES: IncomingLineResult = { ok: true, lines: [] };

function releaseIncomingLineParts(buffer: IncomingLineBuffer): void {
  // Drop the references immediately rather than waiting for the enclosing
  // scope: the retained parts are the memory the cap exists to bound.
  buffer.parts = [];
  buffer.pendingLength = 0;
  buffer.pendingBytes = 0;
}

function incomingLineTooLargeError(
  buffer: IncomingLineBuffer,
): CodexError.CodexAppServerIncomingMessageTooLargeError {
  return new CodexError.CodexAppServerIncomingMessageTooLargeError({
    maxBytes: buffer.maxBytes,
  });
}

function stripTrailingCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/**
 * Consume one decoded chunk. Complete lines are returned in order; the trailing
 * partial line stays retained until its terminator arrives.
 *
 * Reports the typed limit error as soon as a line would pass `buffer.maxBytes`,
 * without ever joining or measuring the over-limit text. The caller decides
 * what that means: the stdin protocol reader fails the stream so the error
 * travels the normal termination path, while a diagnostic reader such as
 * stderr can warn and keep going. When the over-limit line's own terminator is
 * inside this chunk the reader resumes right after it, so neighbouring valid
 * lines in the same chunk are still returned; only when the terminator has not
 * arrived yet is the remainder discarded until the next one, so a continuing
 * reader always resumes on a genuine line boundary.
 */
export function appendIncomingChunk(buffer: IncomingLineBuffer, chunk: string): IncomingLineResult {
  let start = 0;
  if (buffer.discarding) {
    const resyncIndex = chunk.indexOf("\n");
    if (resyncIndex === -1) {
      return NO_INCOMING_LINES;
    }
    buffer.discarding = false;
    start = resyncIndex + 1;
  }

  const lines: Array<string> = [];
  let error: CodexError.CodexAppServerIncomingMessageTooLargeError | undefined;
  let newlineIndex = chunk.indexOf("\n", start);
  while (newlineIndex !== -1) {
    const segment = chunk.slice(start, newlineIndex);
    if (buffer.pendingBytes + Buffer.byteLength(segment, "utf8") > buffer.maxBytes) {
      // The over-limit line ends here, so no resync is needed: release what was
      // retained for it and carry on with the next line in this chunk.
      releaseIncomingLineParts(buffer);
      error ??= incomingLineTooLargeError(buffer);
    } else if (buffer.parts.length > 0) {
      buffer.parts.push(segment);
      lines.push(stripTrailingCarriageReturn(buffer.parts.join("")));
      releaseIncomingLineParts(buffer);
    } else {
      lines.push(stripTrailingCarriageReturn(segment));
    }
    start = newlineIndex + 1;
    newlineIndex = chunk.indexOf("\n", start);
  }

  if (start < chunk.length) {
    const rest = start === 0 ? chunk : chunk.slice(start);
    const restBytes = Buffer.byteLength(rest, "utf8");
    if (buffer.pendingBytes + restBytes > buffer.maxBytes) {
      // The terminator has not arrived: drop the retained prefix now and skip
      // the rest of this over-limit line when it shows up.
      releaseIncomingLineParts(buffer);
      buffer.discarding = true;
      error ??= incomingLineTooLargeError(buffer);
    } else {
      buffer.parts.push(rest);
      buffer.pendingLength += rest.length;
      buffer.pendingBytes += restBytes;
    }
  }

  if (error !== undefined) {
    return { ok: false, error, lines };
  }
  return lines.length === 0 ? NO_INCOMING_LINES : { ok: true, lines };
}

/**
 * Take the unterminated trailing line at end of stream. Reports the typed limit
 * error instead of a line when the stream ended inside an over-limit line,
 * because only a truncated fragment of that message was ever retained.
 */
export function flushIncomingLineBuffer(buffer: IncomingLineBuffer): IncomingLineFlushResult {
  if (buffer.discarding || buffer.pendingBytes > buffer.maxBytes) {
    releaseIncomingLineParts(buffer);
    buffer.discarding = false;
    return {
      ok: false,
      error: new CodexError.CodexAppServerIncomingMessageTooLargeError({
        maxBytes: buffer.maxBytes,
      }),
    };
  }
  const line = buffer.parts.join("");
  releaseIncomingLineParts(buffer);
  return { ok: true, line };
}

/**
 * Records the serialized wire length (in UTF-16 code units) of every decoded
 * JSON-RPC response result object. Callers such as the Codex session runtime
 * use it to decide whether a thread snapshot is too large to decode or
 * backfill in full, without re-serializing the payload.
 */
const wireMessageLengths = new WeakMap<object, number>();

export function readWireMessageLength(value: unknown): number | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  return wireMessageLengths.get(value);
}

function recordWireMessageLength(message: unknown, line: string): void {
  if (!isObject(message) || !("result" in message)) {
    return;
  }
  const result = message.result;
  if (isObject(result)) {
    wireMessageLengths.set(result, line.length);
  }
}

function isIncomingRequest(value: unknown): value is CodexAppServerIncomingRequest {
  if (!isObject(value) || typeof value.method !== "string") {
    return false;
  }
  return isJsonRpcId(value.id);
}

function isIncomingNotification(value: unknown): value is CodexAppServerIncomingNotification {
  return isObject(value) && typeof value.method === "string" && !("id" in value);
}

function isIncomingResponse(value: unknown): value is typeof JsonRpcResponseEnvelope.Type {
  return isJsonRpcResponseEnvelope(value);
}

function summarizeUnknownProtocolMessage(value: unknown): Record<string, unknown> {
  if (!isObject(value)) {
    return {
      valueType: typeof value,
    };
  }

  const keys = Object.keys(value).toSorted();
  return {
    keys,
    hasId: "id" in value,
    hasMethod: "method" in value,
    method: typeof value.method === "string" ? value.method : null,
    idType: "id" in value ? typeof value.id : null,
  };
}

function truncateDiagnostic(input: string): string {
  if (input.length <= MAX_PROTOCOL_DIAGNOSTIC_LENGTH) {
    return input;
  }
  return `${input.slice(0, MAX_PROTOCOL_DIAGNOSTIC_LENGTH)}...<truncated>`;
}

const encodeJsonString = Schema.encodeUnknownEffect(Schema.UnknownFromJsonString);
const decodeJsonString = Schema.decodeUnknownEffect(Schema.UnknownFromJsonString);

const encodeWireMessage = (
  message: Record<string, unknown>,
): Effect.Effect<string, CodexError.CodexAppServerProtocolParseError> =>
  encodeJsonString(message).pipe(
    Effect.map((encoded) => `${encoded}\n`),
    Effect.mapError(
      (cause) =>
        new CodexError.CodexAppServerProtocolParseError({
          detail: "Failed to encode Codex App Server message",
          cause,
        }),
    ),
  );

const decodeWireMessage = (
  line: string,
): Effect.Effect<unknown, CodexError.CodexAppServerProtocolParseError> =>
  decodeJsonString(line).pipe(
    Effect.mapError(
      (cause) =>
        new CodexError.CodexAppServerProtocolParseError({
          detail: "Failed to decode Codex App Server wire message",
          cause,
        }),
    ),
  );

const normalizeIncomingError = (error: unknown, detail: string): CodexError.CodexAppServerError =>
  isCodexAppServerError(error)
    ? error
    : new CodexError.CodexAppServerTransportError({
        detail,
        cause: error,
      });

const toProtocolMessage = (
  requestId: string | number,
  fields: {
    readonly result?: unknown;
    readonly error?: CodexError.CodexAppServerProtocolErrorShape;
  },
): { readonly [key: string]: unknown } => ({
  id: requestId,
  ...(fields.result !== undefined ? { result: fields.result } : {}),
  ...(fields.error !== undefined ? { error: fields.error } : {}),
});

export const makeCodexAppServerPatchedProtocol = Effect.fn("makeCodexAppServerPatchedProtocol")(
  function* (
    options: CodexAppServerPatchedProtocolOptions,
  ): Effect.fn.Return<CodexAppServerPatchedProtocol, never, Scope.Scope> {
    const protocolScope = yield* Scope.Scope;
    const outgoing = yield* Queue.unbounded<string, Cause.Done<void>>();
    // Journal owners can backpressure stdout to retain every notification with
    // finite storage. Responses share stdout and can wait behind those records.
    // Other callers retain the existing lossless or diagnostic queue behavior.
    const incomingNotifications = yield* options.notificationQueueCapacity !== undefined
      ? Queue.bounded<CodexAppServerIncomingNotification>(options.notificationQueueCapacity)
      : options.losslessNotifications
        ? Queue.unbounded<CodexAppServerIncomingNotification>()
        : Queue.sliding<CodexAppServerIncomingNotification>(RAW_INCOMING_NOTIFICATION_QUEUE_CAPACITY);
    yield* Effect.addFinalizer(() => Queue.shutdown(incomingNotifications));
    let notificationPressureSince: number | undefined;
    const incomingRequests = yield* Queue.sliding<CodexAppServerIncomingRequest>(
      RAW_INCOMING_REQUEST_QUEUE_CAPACITY,
    );
    const pending = yield* Ref.make(
      new Map<string, Deferred.Deferred<unknown, CodexError.CodexAppServerError>>(),
    );
    const nextRequestId = yield* Ref.make(1);
    const terminationHandled = yield* Ref.make(false);
    const terminationErrorRef = yield* Ref.make<CodexError.CodexAppServerError | undefined>(
      undefined,
    );

    const logProtocol = (event: CodexAppServerProtocolLogEvent) => {
      if (
        event.direction === "incoming" &&
        !options.logIncoming &&
        event.stage !== "decode_failed"
      ) {
        return Effect.void;
      }
      if (event.direction === "outgoing" && !options.logOutgoing) {
        return Effect.void;
      }
      return (
        options.logger?.(event) ??
        Effect.logDebug("Codex App Server protocol event").pipe(Effect.annotateLogs({ event }))
      );
    };

    const failAllPending = (error: CodexError.CodexAppServerError) =>
      Ref.get(pending).pipe(
        Effect.flatMap((current) =>
          Effect.forEach([...current.values()], (deferred) => Deferred.fail(deferred, error), {
            discard: true,
          }),
        ),
        Effect.andThen(Ref.set(pending, new Map())),
      );

    const handleTermination = (classify: () => Effect.Effect<CodexError.CodexAppServerError>) =>
      Ref.modify(terminationHandled, (handled) => {
        if (handled) {
          return [Effect.void, true] as const;
        }
        return [
          Effect.gen(function* () {
            const error = yield* classify();
            yield* Ref.set(terminationErrorRef, error);
            yield* failAllPending(error);
            yield* Queue.end(outgoing);
            if (options.onTermination) {
              yield* options.onTermination(error);
            }
          }),
          true,
        ] as const;
      }).pipe(Effect.flatten);

    const offerOutgoing = (message: Record<string, unknown>) =>
      Effect.gen(function* () {
        yield* logProtocol({
          direction: "outgoing",
          stage: "decoded",
          payload: message,
        });
        const encoded = yield* encodeWireMessage(message);
        yield* logProtocol({
          direction: "outgoing",
          stage: "raw",
          payload: encoded,
        });
        const accepted = yield* Queue.offer(outgoing, encoded);
        if (!accepted) {
          // The outgoing queue is ended only by termination. Fail the caller now
          // with the recorded cause instead of registering a response deferred
          // that no reader will ever complete: after an over-limit line or a
          // transport failure the app-server child may still be alive, and a
          // request that silently hangs would keep the session looking healthy.
          const terminated = yield* Ref.get(terminationErrorRef);
          return yield* Effect.fail(
            terminated ??
              new CodexError.CodexAppServerTransportError({
                detail: "Codex App Server protocol has terminated",
                cause: undefined,
              }),
          );
        }
      });

    const removePending = (requestId: string) =>
      Ref.update(pending, (current) => {
        if (!current.has(requestId)) {
          return current;
        }
        const next = new Map(current);
        next.delete(requestId);
        return next;
      });

    const resolvePending = (
      requestId: string,
      handler: (
        deferred: Deferred.Deferred<unknown, CodexError.CodexAppServerError>,
      ) => Effect.Effect<void>,
    ) =>
      Ref.modify(pending, (current) => {
        const deferred = current.get(requestId);
        if (!deferred) {
          return [Effect.void, current] as const;
        }
        const next = new Map(current);
        next.delete(requestId);
        return [handler(deferred), next] as const;
      }).pipe(Effect.flatten);

    const respond = (requestId: string | number, result: unknown) =>
      offerOutgoing(toProtocolMessage(requestId, { result }));

    const respondError = (
      requestId: string | number,
      error: CodexError.CodexAppServerRequestError,
    ) => offerOutgoing(toProtocolMessage(requestId, { error: error.toProtocolError() }));

    const handleResponse = (response: typeof JsonRpcResponseEnvelope.Type) => {
      const requestId = String(response.id);
      const protocolError = response.error;
      if (protocolError !== undefined) {
        return resolvePending(requestId, (deferred) =>
          Deferred.fail(
            deferred,
            CodexError.CodexAppServerRequestError.fromProtocolError(protocolError),
          ),
        );
      }
      return resolvePending(requestId, (deferred) => Deferred.succeed(deferred, response.result));
    };

    const runRequestHandler = (request: CodexAppServerIncomingRequest) => {
      if (!options.onRequest) {
        return Effect.void;
      }

      // Codex can send approval/user-input requests while it continues to emit
      // notifications. The official client detaches request waits from its
      // event loop; doing the same here prevents a pending UI decision from
      // blocking all later stdout JSON-RPC messages.
      return options.onRequest(request).pipe(
        Effect.matchEffect({
          onFailure: (error) => respondError(request.id, CodexError.normalizeToRequestError(error)),
          onSuccess: (result) => respond(request.id, result),
        }),
        Effect.catchCause((cause) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: {
              detail: "Codex App Server request dispatch failed",
              method: request.method,
              idType: typeof request.id,
              cause: truncateDiagnostic(Cause.pretty(cause)),
            },
          }).pipe(
            Effect.andThen(
              respondError(
                request.id,
                CodexError.CodexAppServerRequestError.internalError(
                  "Codex App Server request handler failed",
                ),
              ).pipe(
                Effect.catchCause((respondCause) =>
                  logProtocol({
                    direction: "outgoing",
                    stage: "decode_failed",
                    payload: {
                      detail: "Codex App Server request error response failed",
                      method: request.method,
                      idType: typeof request.id,
                      cause: truncateDiagnostic(Cause.pretty(respondCause)),
                    },
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    };

    const handleRequest = (request: CodexAppServerIncomingRequest) =>
      Queue.offer(incomingRequests, request).pipe(
        Effect.andThen(
          options.onRequest
            ? runRequestHandler(request).pipe(Effect.forkIn(protocolScope), Effect.asVoid)
            : Effect.void,
        ),
        Effect.asVoid,
      );

    const runNotificationHandler = (notification: CodexAppServerIncomingNotification) =>
      options.onNotification
        ? options.onNotification(notification).pipe(
            Effect.catchCause((cause) =>
              logProtocol({
                direction: "incoming",
                stage: "decode_failed",
                payload: {
                  detail: "Codex App Server notification dispatch failed",
                  method: notification.method,
                  cause: truncateDiagnostic(Cause.pretty(cause)),
                },
              }),
            ),
          )
        : Effect.void;

    const offerNotification = (notification: CodexAppServerIncomingNotification) =>
      Effect.suspend(() => {
        const offer = Queue.offer(incomingNotifications, notification);
        if (
          options.notificationQueueCapacity === undefined ||
          Queue.sizeUnsafe(incomingNotifications) < options.notificationQueueCapacity
        ) {
          return offer;
        }
        return Effect.gen(function* () {
          notificationPressureSince = yield* Clock.currentTimeMillis;
          return yield* offer;
        }).pipe(
          Effect.ensuring(Effect.sync(() => {
            notificationPressureSince = undefined;
          })),
        );
      });

    const handleNotification = (notification: CodexAppServerIncomingNotification) =>
      offerNotification(notification).pipe(
        Effect.andThen(
          // Notifications can trigger renderer projection, disk writes, and
          // schema fallback handling. The JSON-RPC stdin reader must keep
          // draining responses even if one notification handler is slow or
          // waiting on the UI; otherwise a later response to `turn/start` or
          // `thread/read` can be trapped behind unrelated notification work.
          options.onNotification
            ? runNotificationHandler(notification).pipe(Effect.forkIn(protocolScope), Effect.asVoid)
            : Effect.void,
        ),
        Effect.asVoid,
      );

    const routeMessage = (
      message: unknown,
    ): Effect.Effect<void, CodexError.CodexAppServerError> => {
      if (isIncomingRequest(message)) {
        return handleRequest(message);
      }
      if (isIncomingNotification(message)) {
        return handleNotification(message);
      }
      if (isIncomingResponse(message)) {
        return handleResponse(message);
      }
      return Effect.fail(
        new CodexError.CodexAppServerProtocolParseError({
          detail: "Received protocol message in an unknown shape",
          cause: summarizeUnknownProtocolMessage(message),
        }),
      );
    };

    const handleLine = (line: string): Effect.Effect<void, CodexError.CodexAppServerError> => {
      if (line.trim().length === 0) {
        return Effect.void;
      }
      return logProtocol({
        direction: "incoming",
        stage: "raw",
        payload: line,
      }).pipe(
        Effect.flatMap(() => decodeWireMessage(line)),
        Effect.tap((decoded) => {
          recordWireMessageLength(decoded, line);
          return logProtocol({
            direction: "incoming",
            stage: "decoded",
            payload: decoded,
          });
        }),
        Effect.flatMap(routeMessage),
        Effect.catchTag("CodexAppServerProtocolParseError", (error) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: {
              detail: error.detail,
              cause: error.cause,
              lineByteLength: Buffer.byteLength(line, "utf8"),
            },
          }),
        ),
      );
    };

    // The stdin reader is the only consumer of this buffer and runs on one
    // fiber, so a plain mutable buffer is safe and avoids re-copying the
    // accumulated text for every chunk of a very large single-line response.
    const incomingLineBuffer = makeIncomingLineBuffer(options.maxIncomingLineBytes);
    yield* options.stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk): Effect.Effect<void, CodexError.CodexAppServerError> => {
        const result = appendIncomingChunk(incomingLineBuffer, chunk);
        if (!result.ok) {
          // Fail the stream so the over-limit line travels the same termination
          // path as any other incoming transport error: pending requests are
          // rejected with the typed error instead of waiting forever.
          return Effect.fail(result.error);
        }
        return result.lines.length === 0
          ? Effect.void
          : Effect.forEach(result.lines, handleLine, { discard: true });
      }),
      Effect.matchEffect({
        onFailure: (error) =>
          handleTermination(() =>
            Effect.succeed(normalizeIncomingError(error, "Codex App Server input stream failed")),
          ),
        onSuccess: () =>
          Effect.suspend((): Effect.Effect<void, CodexError.CodexAppServerError> => {
            const flushed = flushIncomingLineBuffer(incomingLineBuffer);
            if (!flushed.ok) {
              return Effect.fail(flushed.error);
            }
            return flushed.line.trim().length === 0 ? Effect.void : handleLine(flushed.line);
          }).pipe(
            Effect.matchEffect({
              onFailure: (error) => handleTermination(() => Effect.succeed(error)),
              onSuccess: () =>
                handleTermination(
                  () =>
                    options.terminationError ??
                    Effect.succeed(
                      new CodexError.CodexAppServerTransportError({
                        detail: "Codex App Server input stream ended",
                        cause: new Error("Codex App Server input stream ended"),
                      }),
                    ),
                ),
            }),
          ),
      }),
      Effect.forkScoped,
    );

    yield* Stream.fromQueue(outgoing).pipe(Stream.run(options.stdio.stdout()), Effect.forkScoped);

    const request = (method: string, payload?: unknown) =>
      Effect.gen(function* () {
        const requestId = yield* Ref.modify(
          nextRequestId,
          (current) => [current, current + 1] as const,
        );
        const deferred = yield* Deferred.make<unknown, CodexError.CodexAppServerError>();
        yield* Ref.update(pending, (current) => new Map(current).set(String(requestId), deferred));
        yield* offerOutgoing({
          id: requestId,
          method,
          ...(payload !== undefined ? { params: payload } : {}),
        }).pipe(
          Effect.catch((error) =>
            removePending(String(requestId)).pipe(Effect.andThen(Effect.fail(error))),
          ),
        );
        const wait = Deferred.await(deferred);
        const pressureTimeout = options.notificationPressureTimeoutMs;
        const waitForPressureTimeout = (timeout: number) => Effect.gen(function* () {
          const waitStarted = yield* Clock.currentTimeMillis;
          for (;;) {
            const now = yield* Clock.currentTimeMillis;
            if (
              notificationPressureSince !== undefined &&
              now - Math.max(waitStarted, notificationPressureSince) >= timeout
            ) {
              return yield* new CodexError.CodexAppServerTransportError({
                detail: "Codex App Server response is unconfirmed while provider events wait to be saved.",
                cause: "notification-backpressure",
              });
            }
            yield* Effect.sleep(Math.min(250, timeout));
          }
        });
        return yield* (pressureTimeout === undefined
          ? wait
          : Effect.raceFirst(wait, waitForPressureTimeout(pressureTimeout))
        ).pipe(Effect.ensuring(removePending(String(requestId))));
      });

    const notify = (method: string, payload?: unknown) =>
      offerOutgoing({
        method,
        ...(payload !== undefined ? { params: payload } : {}),
      });

    return {
      incomingNotifications:
        options.notificationQueueCapacity === undefined
          ? Stream.fromQueue(incomingNotifications)
          : Stream.fromEffectRepeat(Queue.take(incomingNotifications)),
      incomingRequests: Stream.fromQueue(incomingRequests),
      request,
      notify,
      respond,
      respondError,
    } satisfies CodexAppServerPatchedProtocol;
  },
);
