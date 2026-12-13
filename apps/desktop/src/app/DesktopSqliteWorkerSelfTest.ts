import { once } from "node:events";
import { Worker } from "node:worker_threads";

/** Exercise the staged worker BLOB and close boundaries using a disposable database. */
export async function runSqliteWorkerRoundTrip(entry: URL): Promise<boolean> {
  const signal = AbortSignal.timeout(10_000);
  const worker = new Worker(entry, {
    execArgv: [],
    workerData: {
      filename: ":memory:",
      readOnly: false,
      allowExtension: false,
      busyTimeoutMs: 0,
      prepareCacheSize: 4,
      prepareCacheTTLMillis: 60_000,
    },
  });
  const exited = once(worker, "exit", { signal });
  void exited.catch(() => undefined);
  let joined = false;
  let id = 0;

  const request = async (
    operation:
      | { readonly type: "close" }
      | {
          readonly type: "execute";
          readonly sql: string;
          readonly params: ReadonlyArray<Uint8Array>;
        },
  ) => {
    const response = once(worker, "message", { signal });
    worker.postMessage(
      {
        ...operation,
        version: 1,
        id: ++id,
        mode: "values",
        unprepared: false,
        safeIntegers: false,
        nowMs: Date.now(),
      },
      [],
    );
    const [reply] = await response;
    if (reply?.version !== 1 || reply.id !== id)
      throw new Error("SQLite worker reply did not match.");
    return reply;
  };

  try {
    const [ready] = await once(worker, "message", { signal });
    if (ready?.version !== 1 || ready.type !== "ready") return false;
    const created = await request({
      type: "execute",
      sql: "CREATE TABLE smoke (value BLOB)",
      params: [],
    });
    if (created.type !== "executed" || created.result?.kind !== "write") return false;
    const blob = new Uint8Array([12, 34]);
    const inserted = await request({
      type: "execute",
      sql: "INSERT INTO smoke VALUES (?)",
      params: [blob],
    });
    if (inserted.type !== "executed" || inserted.result?.changes !== 1) return false;
    const result = await request({ type: "execute", sql: "SELECT value FROM smoke", params: [] });
    const value: unknown = result.result?.rows?.[0]?.[0];
    if (
      result.type !== "executed" ||
      !(value instanceof Uint8Array) ||
      value.length !== 2 ||
      value[0] !== 12 ||
      value[1] !== 34
    )
      return false;
    const closed = await request({ type: "close" });
    const [code] = await exited;
    joined = true;
    return closed.type === "closed" && code === 0;
  } finally {
    // This deadline path only owns a disposable in-memory database.
    if (!joined) await worker.terminate();
  }
}
