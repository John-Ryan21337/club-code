import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as NodeSqliteClient from "./NodeSqliteClient.ts";
import type { SqliteWorkerReply, SqliteWorkerRequest } from "./sqliteWorkerProtocol.ts";

function observePosts(onPost: (request: SqliteWorkerRequest, worker: Worker) => void) {
  const post = Worker.prototype.postMessage;
  vi.spyOn(Worker.prototype, "postMessage").mockImplementation(
    function (this: Worker, request, transferList) {
      post.call(this, request, transferList);
      onPost(request as SqliteWorkerRequest, this);
    },
  );
}

function fixture() {
  const folder = mkdtempSync(join(process.cwd(), ".sqlite-worker-test-"));
  const filename = join(folder, "state.sqlite");
  return {
    folder,
    filename,
    runtime: ManagedRuntime.make(NodeSqliteClient.layer({ filename, busyTimeoutMs: 8_000 })),
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}

const waitForAdmission = <A>(promise: Promise<A>) =>
  Effect.runPromise(Effect.promise(() => promise).pipe(Effect.timeout("5 seconds")));

afterEach(() => vi.restoreAllMocks());

describe("filename SQLite worker", () => {
  it("serves loopback HTTP during a native writer wait and joins cancellation before rollback", async () => {
    const { filename, runtime, remove } = fixture();
    const owner = new DatabaseSync(filename);
    const http = createServer((_request, response) => response.end("ready"));
    try {
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      const address = http.address();
      if (address === null || typeof address === "string")
        throw new Error("Fixture HTTP port unavailable.");
      const url = `http://127.0.0.1:${address.port}/`;
      const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
      await runtime.runPromise(sql`CREATE TABLE writes(value TEXT NOT NULL)`);
      owner.exec("BEGIN IMMEDIATE");

      const admitted = Promise.withResolvers<void>();
      const posted: string[] = [];
      observePosts((request) => {
        if (request.type !== "execute") return;
        posted.push(request.sql);
        if (request.params[0] === "cancelled") admitted.resolve();
      });
      const blocked = runtime.runFork(
        sql.withTransaction(sql`INSERT INTO writes VALUES (${"cancelled"})`),
      );
      await waitForAdmission(admitted.promise);
      expect(await (await fetch(url, { signal: AbortSignal.timeout(3_000) })).text()).toBe("ready");
      expect(blocked.pollUnsafe()).toBeUndefined();

      const interrupted = Effect.runPromise(Fiber.interrupt(blocked));
      const contender = runtime.runPromise(sql`INSERT INTO writes VALUES (${"committed"})`);
      void contender.catch(() => undefined);
      expect(await (await fetch(url, { signal: AbortSignal.timeout(3_000) })).text()).toBe("ready");
      expect(blocked.pollUnsafe()).toBeUndefined();
      expect(posted).toEqual(["BEGIN", "INSERT INTO writes VALUES (?)"]);

      owner.exec("ROLLBACK");
      await interrupted;
      await contender;
      expect(posted).toEqual([
        "BEGIN",
        "INSERT INTO writes VALUES (?)",
        "ROLLBACK",
        "INSERT INTO writes VALUES (?)",
      ]);
      expect(await runtime.runPromise(sql`SELECT value FROM writes`)).toEqual([
        { value: "committed" },
      ]);
    } finally {
      owner.close();
      http.closeAllConnections();
      http.close();
      await runtime.dispose();
      remove();
    }
  });

  it("keeps statement modes, value types and nested stream queries usable", async () => {
    const { runtime, remove } = fixture();
    try {
      const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
      const source = new Uint8Array([9, 3, 7, 9]);
      const blob = new DataView(source.buffer, 1, 2);
      const rowQuery = sql.unsafe<Record<string, unknown>>(
        `SELECT $value AS "__proto__", ? AS bytes, NULL AS missing`,
        [{ value: 9_007_199_254_740_993n }, blob],
      );
      const rows = await runtime.runPromise(
        rowQuery.pipe(Effect.provideService(SqlClient.SafeIntegers, true)),
      );
      expect(Object.getPrototypeOf(rows[0])).toBeNull();
      expect(Object.hasOwn(rows[0]!, "__proto__")).toBe(true);
      expect(rows[0]?.["__proto__"]).toBe(9_007_199_254_740_993n);
      expect(rows[0]?.["bytes"]).toEqual(new Uint8Array([3, 7]));
      expect(rows[0]?.["missing"]).toBeNull();
      expect(source).toEqual(new Uint8Array([9, 3, 7, 9]));

      const statement = sql`SELECT 7 AS value`;
      expect(
        await runtime.runPromise(
          statement.values.pipe(Effect.provideService(SqlClient.SafeIntegers, true)),
        ),
      ).toEqual([[7n]]);
      expect(await runtime.runPromise(statement.unprepared)).toEqual([{ value: 7 }]);
      const nested = Stream.runCollect(Stream.mapEffect(statement.stream, () => statement));
      expect(await runtime.runPromise(nested)).toEqual([[{ value: 7 }]]);
      expect(await runtime.runPromise(sql.withTransaction(nested))).toEqual([[{ value: 7 }]]);
    } finally {
      await runtime.dispose();
      remove();
    }
  });

  it("keeps an online backup valid while writes use the same database and joins worker exit", async () => {
    const { folder, filename, runtime, remove } = fixture();
    const snapshot = join(folder, "backup.sqlite");
    try {
      const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
      const backup = await runtime.runPromise(Effect.service(NodeSqliteClient.SqliteBackup));
      await runtime.runPromise(sql`PRAGMA journal_mode = WAL`);
      await runtime.runPromise(sql`CREATE TABLE data(id INTEGER PRIMARY KEY, content BLOB)`);
      await runtime.runPromise(sql`INSERT INTO data VALUES (1, zeroblob(1024))`);

      const admitted = Promise.withResolvers<Worker>();
      observePosts((request, worker) => {
        if (request.type === "backup") admitted.resolve(worker);
      });
      const copy = runtime.runPromise(backup.backupTo(snapshot));
      void copy.catch(() => undefined);
      const worker = await waitForAdmission(admitted.promise);
      const workerExit = once(worker, "exit");
      await runtime.runPromise(
        sql.withTransaction(sql`INSERT INTO data VALUES (2, zeroblob(1024))`),
      );
      expect(await copy).toBeGreaterThan(0);
      await runtime.dispose();
      expect(await workerExit).toEqual([0]);

      const copied = new DatabaseSync(snapshot, { readOnly: true });
      try {
        expect(copied.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        const ids = copied
          .prepare("SELECT id FROM data ORDER BY id")
          .all()
          .map((row) => row["id"]);
        expect([[1], [1, 2]]).toContainEqual(ids);
      } finally {
        copied.close();
      }
      const reopened = new DatabaseSync(filename, { readOnly: true });
      try {
        expect(reopened.prepare("SELECT count(*) AS count FROM data").get()).toEqual({ count: 2 });
      } finally {
        reopened.close();
      }
    } finally {
      await runtime.dispose();
      remove();
    }
  });

  it("retires a failed transport after native work without replaying the write", async () => {
    const { filename, runtime, remove } = fixture();
    try {
      const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
      await runtime.runPromise(sql`CREATE TABLE writes(value TEXT NOT NULL)`);
      observePosts((request, worker) => {
        if (request.type === "execute") {
          // Deliver an out-of-order frame after the actual writer was posted.
          worker.emit("message", {
            version: 1,
            type: "backedUp",
            id: request.id + 1,
            pages: 2,
          } satisfies SqliteWorkerReply);
        }
      });
      const first = await runtime.runPromise(
        Effect.flip(sql`INSERT INTO writes VALUES (${"once"})`),
      );
      const second = await runtime.runPromise(
        Effect.flip(sql`INSERT INTO writes VALUES (${"replayed"})`),
      );
      expect(first.isRetryable).toBe(false);
      expect(second.isRetryable).toBe(false);
      await expect(runtime.dispose()).rejects.toThrow(
        "owned SQLite worker connection is unavailable",
      );
      const database = new DatabaseSync(filename);
      try {
        expect(database.prepare("SELECT value FROM writes").all()).toEqual([{ value: "once" }]);
      } finally {
        database.close();
      }
    } finally {
      await runtime.dispose().catch(() => undefined);
      remove();
    }
  });
});
