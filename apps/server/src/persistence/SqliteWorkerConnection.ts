import { Worker } from "node:worker_threads";

import * as Semaphore from "@cafecode/shared/InterruptSafeSemaphore";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Client from "effect/unstable/sql/SqlClient";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { classifySqliteError, isSqlError, SqlError } from "effect/unstable/sql/SqlError";

import {
  restoreNativeError,
  snapshotBindings,
  SQLITE_WORKER_PROTOCOL,
  type SqliteWorkerOperation,
  type SqliteWorkerOptions,
  type SqliteWorkerReply,
  type SqliteWorkerRequest,
  type SqliteWorkerResult,
} from "./sqliteWorkerProtocol.ts";

type Operation = Exclude<SqliteWorkerOperation, { type: "close" }>;
type StatementMode = Extract<Operation, { type: "execute" }>["mode"];
type OperationReply = Extract<SqliteWorkerReply, { type: "executed" | "backedUp" }>;

interface PendingOperation {
  readonly expected: StatementMode | "backup";
  readonly resolve: (reply: OperationReply) => void;
  readonly reject: (cause: unknown) => void;
}

const unavailable = () => new Error("The owned SQLite worker connection is unavailable.");

function operationError(cause: unknown, operation: "prepare" | "execute" | "backup"): SqlError {
  if (isSqlError(cause)) return cause;
  return new SqlError({
    reason: classifySqliteError(cause, {
      message:
        operation === "backup"
          ? "Failed to back up the database"
          : `Failed to ${operation} statement`,
      operation,
    }),
  });
}

/** Owns one private worker and keeps only the admitted statement and backup. */
class OwnedSqliteWorker {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private readonly exited: Promise<number>;
  private readonly pending = new Map<number, PendingOperation>();
  private nextId = 0;
  private initialized = false;
  private exitCode: number | undefined;
  private failure: Error | undefined;
  private closeId: number | undefined;
  private closeAcknowledged = false;

  constructor(options: SqliteWorkerOptions) {
    const ready = Promise.withResolvers<void>();
    this.ready = ready.promise;
    // A construction-time failure may arrive before the Effect awaits ready.
    void this.ready.catch(() => undefined);
    const exited = Promise.withResolvers<number>();
    this.exited = exited.promise;
    this.worker = new Worker(
      new URL(
        import.meta.url.endsWith(".ts") ? "./sqliteWorker.ts" : "./sqlite-worker.mjs",
        import.meta.url,
      ),
      // The entry is a file even if an embedding caller started with --eval
      // or --input-type. It needs no additional Node flags on supported Node.
      { workerData: options, execArgv: [] },
    );
    this.worker.on("message", (reply: SqliteWorkerReply) => {
      if (this.receive(reply)) ready.resolve();
    });
    this.worker.on("messageerror", () => this.failProtocol());
    this.worker.on("error", () => {
      // A Node worker error is followed by exit. Native ownership still exists
      // until that event, so keep all pending requests joined until then.
      this.failure ??= unavailable();
    });
    this.worker.once("exit", (code) => {
      this.exitCode = code;
      if (code !== 0 || !this.closeAcknowledged) this.failure ??= unavailable();
      if (!this.initialized) ready.reject(this.failure ?? unavailable());
      for (const pending of this.pending.values()) pending.reject(this.failure ?? unavailable());
      this.pending.clear();
      exited.resolve(code);
    });
  }

  private failProtocol(): void {
    this.failure ??= unavailable();
    // Let the worker drain work already posted and close the native database.
    // Interruption and protocol failure never terminate a possible writer.
    this.sendClose();
  }

  private sendClose(): void {
    if (this.closeId !== undefined || this.exitCode !== undefined) return;
    this.closeId = ++this.nextId;
    try {
      const request = {
        version: SQLITE_WORKER_PROTOCOL,
        id: this.closeId,
        type: "close",
      } satisfies SqliteWorkerRequest;
      this.worker.postMessage(request, []);
    } catch {
      this.failure ??= unavailable();
    }
  }

  private receive(reply: SqliteWorkerReply): boolean {
    if (reply?.version !== SQLITE_WORKER_PROTOCOL) {
      this.failProtocol();
      return false;
    }
    if (reply.type === "ready") {
      if (this.initialized) this.failProtocol();
      if (this.failure !== undefined) return false;
      this.initialized = true;
      return true;
    }
    if (reply.type === "closed") {
      if (reply.id === this.closeId && !this.closeAcknowledged) this.closeAcknowledged = true;
      else this.failProtocol();
      return false;
    }
    if (this.failure !== undefined) return false;
    if (reply.type === "failure" && reply.error && typeof reply.error === "object") {
      if (reply.phase === "open" && reply.id === 0 && !this.initialized) {
        this.failure = restoreNativeError(reply.error);
        return false;
      }
      if (reply.phase === "close" && reply.id === this.closeId) {
        this.failure = restoreNativeError(reply.error);
        return false;
      }
      const pending = this.pending.get(reply.id);
      if (
        (pending &&
          pending.expected !== "backup" &&
          (reply.phase === "prepare" || reply.phase === "execute")) ||
        (pending?.expected === "backup" && reply.phase === "backup")
      ) {
        this.pending.delete(reply.id);
        pending.reject(operationError(restoreNativeError(reply.error), reply.phase));
        return false;
      }
    }
    const pending = this.pending.get(reply.id);
    if (
      (reply.type === "executed" &&
        pending &&
        pending.expected !== "backup" &&
        isValidResult(reply.result, pending.expected)) ||
      (reply.type === "backedUp" &&
        pending?.expected === "backup" &&
        Number.isSafeInteger(reply.pages) &&
        reply.pages >= 0)
    ) {
      this.pending.delete(reply.id);
      pending.resolve(reply);
    } else {
      this.failProtocol();
    }
    return false;
  }

  waitUntilReady(): Promise<void> {
    return this.ready;
  }

  dispatch(operation: Operation): Promise<OperationReply> {
    if (
      !this.initialized ||
      this.closeId !== undefined ||
      this.failure !== undefined ||
      this.exitCode !== undefined
    ) {
      return Promise.reject(unavailable());
    }
    if (this.nextId >= Number.MAX_SAFE_INTEGER - 1) {
      this.failProtocol();
      return Promise.reject(unavailable());
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        expected: operation.type === "backup" ? "backup" : operation.mode,
        resolve,
        reject,
      });
      try {
        const request = {
          ...operation,
          version: SQLITE_WORKER_PROTOCOL,
          id,
        } satisfies SqliteWorkerRequest;
        this.worker.postMessage(request, []);
      } catch {
        this.failProtocol();
      }
    });
  }

  async close(): Promise<void> {
    try {
      await this.ready;
    } catch {
      // Startup already joined the worker's exit before rejecting ready.
    }
    this.sendClose();
    const code = await this.exited;
    if (code !== 0 || !this.closeAcknowledged || this.failure !== undefined) {
      throw this.failure ?? unavailable();
    }
  }
}

function isValidResult(result: SqliteWorkerResult | undefined, mode: StatementMode): boolean {
  switch (result?.kind) {
    case "rows":
      return (
        mode !== "values" &&
        Array.isArray(result.rows) &&
        Array.isArray(result.nullPrototypes) &&
        result.rows.length === result.nullPrototypes.length &&
        result.rows.every(
          (row) => row !== null && typeof row === "object" && !Array.isArray(row),
        ) &&
        result.nullPrototypes.every((value) => typeof value === "boolean")
      );
    case "values":
      return mode === "values" && Array.isArray(result.rows) && result.rows.every(Array.isArray);
    case "write":
      return (
        (typeof result.changes === "number" || typeof result.changes === "bigint") &&
        (typeof result.lastInsertRowid === "number" || typeof result.lastInsertRowid === "bigint")
      );
    default:
      return false;
  }
}

function materializeResult(result: SqliteWorkerResult, raw: boolean): ReadonlyArray<any> {
  if (result.kind === "values") return result.rows;
  if (result.kind === "write") {
    return raw
      ? ({
          changes: result.changes,
          lastInsertRowid: result.lastInsertRowid,
        } as unknown as ReadonlyArray<any>)
      : [];
  }
  // Structured clone normalizes null-prototype records. Restore the native
  // row shape without re-reading column values or their names as properties.
  result.rows.forEach((row, index) => {
    if (result.nullPrototypes[index]) Object.setPrototypeOf(row, null);
  });
  return result.rows;
}

export const makeSqliteWorkerConnection = (
  options: SqliteWorkerOptions,
): Effect.Effect<
  {
    readonly connection: Connection;
    readonly backupTo: (path: string) => Effect.Effect<number, SqlError>;
  },
  never,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const statementLock = yield* Semaphore.make(1);
    const owner = yield* Effect.acquireRelease(
      Effect.sync(() => new OwnedSqliteWorker(options)),
      (worker) => Effect.promise(() => worker.close()),
    );
    yield* Effect.promise(() => owner.waitUntilReady());

    const run = (
      sql: string,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values",
      unprepared = false,
    ) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        const safeIntegers = Context.get(fiber.context, Client.SafeIntegers);
        const clock = fiber.getRef(Clock.Clock);
        return statementLock.withPermit(
          Effect.uninterruptible(
            Effect.tryPromise({
              try: async () => {
                const reply = await owner.dispatch({
                  type: "execute",
                  sql,
                  params: snapshotBindings(params),
                  mode,
                  safeIntegers,
                  unprepared,
                  nowMs: clock.currentTimeMillisUnsafe(),
                });
                if (reply.type !== "executed") throw unavailable();
                return materializeResult(reply.result, mode === "raw");
              },
              catch: (cause) => operationError(cause, "execute"),
            }),
          ),
        );
      });

    const connection: Connection = {
      execute(sql, params, transformRows) {
        const rows = run(sql, params, "rows");
        return transformRows ? Effect.map(rows, transformRows) : rows;
      },
      executeRaw: (sql, params) => run(sql, params, "raw"),
      executeValues: (sql, params) => run(sql, params, "values"),
      executeUnprepared(sql, params, transformRows) {
        const rows = run(sql, params, "rows", true);
        return transformRows ? Effect.map(rows, transformRows) : rows;
      },
      executeStream(sql, params, transformRows) {
        return Stream.fromIterableEffect(connection.execute(sql, params, transformRows));
      },
    };

    return {
      connection,
      backupTo: (path) =>
        Effect.tryPromise({
          try: async () => {
            const reply = await owner.dispatch({ type: "backup", path });
            if (reply.type !== "backedUp") throw unavailable();
            return reply.pages;
          },
          catch: (cause) => operationError(cause, "backup"),
        }),
    };
  });
