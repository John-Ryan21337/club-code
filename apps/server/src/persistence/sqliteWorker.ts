import { backup as backupDatabase, DatabaseSync } from "node:sqlite";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";

import { makePreparedStatementCache } from "./preparedStatementCache.ts";
import {
  encodeNativeError,
  SQLITE_WORKER_PROTOCOL,
  type SqliteWorkerOptions,
  type SqliteWorkerReply,
  type SqliteWorkerRequest,
  type SqliteWorkerResult,
} from "./sqliteWorkerProtocol.ts";

function start(port: MessagePort, options: SqliteWorkerOptions) {
  const send = (reply: SqliteWorkerReply) => port.postMessage(reply);
  const fail = (
    id: number,
    phase: Extract<SqliteWorkerReply, { type: "failure" }>["phase"],
    cause: unknown,
  ) =>
    send({
      version: SQLITE_WORKER_PROTOCOL,
      type: "failure",
      id,
      phase,
      error: encodeNativeError(cause),
    });

  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(options.filename, {
      readOnly: options.readOnly,
      allowExtension: options.allowExtension,
    });
    if (options.busyTimeoutMs > 0) database.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs};`);
  } catch (cause) {
    try {
      database?.close();
    } catch {
      // Keep the open failure while the thread exits and releases ownership.
    }
    fail(0, "open", cause);
    process.exitCode = 1;
    port.close();
    return;
  }

  const db = database;
  const prepared = makePreparedStatementCache({
    prepare: (sql) => db.prepare(sql),
    capacity: options.prepareCacheSize,
    timeToLiveMs: options.prepareCacheTTLMillis,
  });
  let lastRequestId = 0;
  let closing = false;
  let activeBackup: Promise<void> | undefined;

  const close = async (id?: number) => {
    if (closing) return;
    closing = true;
    // Native backup uses libuv and can still hold the source connection even
    // though the worker's message handler has returned to its event loop.
    try {
      await activeBackup;
    } finally {
      try {
        db.close();
        if (id !== undefined) send({ version: SQLITE_WORKER_PROTOCOL, type: "closed", id });
      } catch (cause) {
        process.exitCode = 1;
        if (id !== undefined) fail(id, "close", cause);
      } finally {
        port.close();
      }
    }
  };

  const runBackup = async (request: Extract<SqliteWorkerRequest, { type: "backup" }>) => {
    try {
      // Keep the same source connection as normal writes. Node's online
      // backup can incorporate those writes without restarting the copy.
      const pages = await backupDatabase(db, request.path, { rate: 4_096 });
      send({ version: SQLITE_WORKER_PROTOCOL, type: "backedUp", id: request.id, pages });
    } catch (cause) {
      fail(request.id, "backup", cause);
    } finally {
      activeBackup = undefined;
    }
  };

  const execute = (request: Extract<SqliteWorkerRequest, { type: "execute" }>) => {
    let phase: "prepare" | "execute" = "prepare";
    try {
      const statement = request.unprepared
        ? db.prepare(request.sql)
        : prepared.getOrPrepare(request.sql, request.nowMs);
      phase = "execute";
      statement.setReadBigInts(request.safeIntegers);
      let result: SqliteWorkerResult;
      const params = request.params as unknown as never[];
      if (statement.columns().length > 0) {
        statement.setReturnArrays(request.mode === "values");
        try {
          const rows = statement.all(...params);
          result =
            request.mode === "values"
              ? {
                  kind: "values",
                  rows: rows as unknown as Extract<SqliteWorkerResult, { kind: "values" }>["rows"],
                }
              : {
                  kind: "rows",
                  rows,
                  nullPrototypes: rows.map((row) => Object.getPrototypeOf(row) === null),
                };
        } finally {
          statement.setReturnArrays(false);
        }
      } else {
        const { changes, lastInsertRowid } = statement.run(...params);
        result = { kind: "write", changes, lastInsertRowid };
      }
      send({ version: SQLITE_WORKER_PROTOCOL, type: "executed", id: request.id, result });
    } catch (cause) {
      fail(request.id, phase, cause);
    }
  };

  const failProtocol = () => {
    process.exitCode = 1;
    void close();
  };

  port.on("message", (request: SqliteWorkerRequest) => {
    if (closing) return;
    if (
      request?.version !== SQLITE_WORKER_PROTOCOL ||
      !Number.isSafeInteger(request.id) ||
      request.id <= lastRequestId
    ) {
      failProtocol();
      return;
    }
    lastRequestId = request.id;
    switch (request.type) {
      case "execute":
        execute(request);
        break;
      case "backup":
        if (activeBackup === undefined) {
          // Schedule first so activeBackup is installed even if native backup
          // throws synchronously when starting.
          activeBackup = Promise.resolve().then(() => runBackup(request));
        } else {
          failProtocol();
        }
        break;
      case "close":
        void close(request.id);
        break;
      default:
        failProtocol();
    }
  });
  port.on("messageerror", failProtocol);
  port.on("close", () => void close());
  send({ version: SQLITE_WORKER_PROTOCOL, type: "ready" });
}

if (parentPort === null) throw new Error("SQLite worker requires its owning parent port.");
start(parentPort, workerData as SqliteWorkerOptions);
