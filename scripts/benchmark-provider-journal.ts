// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalTimersInEffect:off
// @effect-diagnostics globalConsole:off
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { constants, setPriority } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  ProviderDriverKind,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as References from "effect/References";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

interface JournalRecord {
  readonly cursor: number;
  readonly event: ProviderRuntimeEvent;
}

interface JournalSnapshot {
  readonly eventCursor: number;
  readonly retainedEventCount: number;
  readonly oldestCursor: number | null;
  readonly newestCursor: number | null;
}

interface Journal {
  readonly startupMaintenance: Effect.Effect<void>;
  readonly snapshot: Effect.Effect<JournalSnapshot>;
  readonly publish: (event: ProviderRuntimeEvent) => Effect.Effect<JournalRecord>;
  readonly replayPageThrough: (
    after: number,
    through: number,
  ) => Effect.Effect<ReadonlyArray<JournalRecord>, { readonly _tag: string }>;
}

interface JournalModule {
  readonly makePersistentProviderDaemonEventJournal: (options: {
    readonly capacity: number;
    readonly ownerKey: string;
    readonly startupPruneDelayMs: number;
  }) => Effect.Effect<Journal, unknown, Scope.Scope | SqlClient.SqlClient>;
}

interface PersistenceModule {
  readonly makeSqlitePersistenceLive: (
    path: string,
  ) => Layer.Layer<SqlClient.SqlClient, unknown, FileSystem.FileSystem | Path.Path>;
}

const args = parseArgs({
  options: {
    "source-root": { type: "string", default: "." },
    label: { type: "string", default: "checkout" },
    events: { type: "string", default: "120000" },
    capacity: { type: "string", default: "50000" },
    "replay-ms": { type: "string", default: "20000" },
  },
}).values;

function readInteger(value: string, option: string, minimum: number, maximum: number): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${option} must be an integer between ${minimum} and ${maximum}.`);
  }
  return number;
}

const checkout = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = resolve(checkout, args["source-root"]);
const relativeSource = relative(checkout, sourceRoot);
if (
  isAbsolute(relativeSource) ||
  relativeSource === ".." ||
  relativeSource.startsWith(`..${sep}`)
) {
  throw new Error("Choose a source root inside this benchmark checkout.");
}

const total = readInteger(args.events, "events", 24, 500_000);
const capacity = readInteger(args.capacity, "capacity", 8, 125_000);
const replayBudgetMs = readInteger(args["replay-ms"], "replay-ms", 100, 120_000);
const completionCursor = Math.floor(total / 2) - 5;
const commandBurst = "synthetic command output\n".repeat(256);
const watchCursors = new Set([2, completionCursor - 1, completionCursor]);
const ownerKey = "provider-daemon";
const provider = ProviderDriverKind.make("codex");
const otherProvider = ProviderDriverKind.make("claudeAgent");
const targetThread = ThreadId.make("synthetic-focus-thread");
const targetTurn = TurnId.make("synthetic-focus-turn");
const targetItem = RuntimeItemId.make("synthetic-assistant-item");

function makeEvent(seq: number): ProviderRuntimeEvent {
  const target = seq === 1 || watchCursors.has(seq);
  const lane = seq % 16;
  const base = {
    eventId: EventId.make(`pressure-${seq}`),
    provider: target || lane % 2 === 0 ? provider : otherProvider,
    threadId: target ? targetThread : ThreadId.make(`synthetic-thread-${lane}`),
    turnId: target ? targetTurn : TurnId.make(`synthetic-turn-${lane}`),
    itemId: target ? targetItem : RuntimeItemId.make(`synthetic-item-${lane}`),
    createdAt: "2026-12-12T00:00:00.000Z",
  };
  if (seq === 1) return { ...base, type: "turn.started", payload: {} };
  if (seq === completionCursor)
    return { ...base, type: "turn.completed", payload: { state: "completed" } };
  if (seq === completionCursor - 1)
    return {
      ...base,
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "synthetic complete answer",
      },
    };
  return {
    ...base,
    type: "content.delta",
    payload: {
      streamKind: target || lane !== 0 ? "assistant_text" : "command_output",
      delta: target
        ? "synthetic complete "
        : lane === 0 && seq % 128 === 0
          ? commandBurst
          : " synthetic text\n",
    },
  };
}

function distribution(samples: ReadonlyArray<number>) {
  const sorted = samples.toSorted((a, b) => a - b);
  const quantile = (q: number) => sorted[Math.floor((sorted.length - 1) * q)] ?? 0;
  return {
    n: sorted.length,
    p50Ms: quantile(0.5),
    p95Ms: quantile(0.95),
    maxMs: sorted.at(-1) ?? 0,
  };
}

async function monitor() {
  const server = createServer((_request, response) => response.end("ready"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (bound === null || typeof bound === "string")
    throw new Error("Fixture loopback server did not bind.");
  const url = `http://127.0.0.1:${bound.port}/`;
  const lag: number[] = [];
  const health: number[] = [];
  let healthFailures = 0;
  let healthInFlight: Promise<void> | undefined;
  let phase = "idle";
  const sampledPhases: Record<string, { callbacks: number; peakRssBytes: number }> = {};
  const intervalMs = 50;
  const initialRss = process.memoryUsage.rss();
  let peakRss = initialRss;
  let lastBeat = performance.now();
  const beat = setInterval(() => {
    const now = performance.now();
    lag.push(Math.max(0, now - lastBeat - intervalMs));
    lastBeat = now;
    const rss = process.memoryUsage.rss();
    peakRss = Math.max(peakRss, rss);
    const current = sampledPhases[phase] ?? { callbacks: 0, peakRssBytes: 0 };
    current.callbacks += 1;
    current.peakRssBytes = Math.max(current.peakRssBytes, rss);
    sampledPhases[phase] = current;
    if (!healthInFlight) {
      healthInFlight = fetch(url, { signal: AbortSignal.timeout(2_000) })
        .then(async (response) => {
          if (!response.ok || (await response.text()) !== "ready")
            throw new Error("Heartbeat failed.");
          health.push(performance.now() - now);
        })
        .catch(() => {
          healthFailures += 1;
        })
        .finally(() => {
          healthInFlight = undefined;
        });
    }
  }, intervalMs);
  return {
    phase: (value: string) => {
      phase = value;
    },
    finish: async () => {
      clearInterval(beat);
      await healthInFlight;
      server.closeAllConnections();
      server.close();
      return {
        eventLoopDelay: distribution(lag),
        httpHeartbeat: distribution(health),
        healthFailures,
        initialRssBytes: initialRss,
        peakRssBytes: peakRss,
        sampledPhases,
      };
    },
  };
}

function probeOversizedSearch(database: DatabaseSync, maximumBytes: number, oldest: number) {
  const sql = `SELECT cursor, emitted_at AS "emittedAt", event_json AS "eventJson"
    FROM provider_daemon_events
    WHERE owner_key = ? AND cursor > ? AND length(event_json) > ? ORDER BY cursor LIMIT 1`;
  const literalSql = sql.replace("length(event_json) > ?", `length(event_json) > ${maximumBytes}`);
  const sample = (query: string, hasBoundThreshold: boolean) => {
    const explain = database.prepare(`EXPLAIN QUERY PLAN ${query}`);
    const queryStatement = database.prepare(query);
    const params = (after: number) =>
      hasBoundThreshold ? [ownerKey, after, maximumBytes] : [ownerKey, after];
    const cursor = Math.max(0, oldest - 1);
    const plan = explain.all(...params(cursor));
    const timings: number[] = [];
    for (let n = 0; n < 12; n++) {
      const started = performance.now();
      queryStatement.get(...params(cursor + n * 127));
      timings.push(performance.now() - started);
    }
    return { plan, duration: distribution(timings) };
  };
  const withoutBenchmarkIndex = sample(sql, true);
  const startedAt = performance.now();
  database.exec(`CREATE INDEX benchmark_oversized_only ON provider_daemon_events(owner_key, cursor)
    WHERE length(event_json) > ${maximumBytes}`);
  const indexBuildMs = performance.now() - startedAt;
  try {
    return {
      withoutBenchmarkIndex,
      indexBuildMs,
      withBoundThreshold: sample(sql, true),
      withLiteralThreshold: sample(literalSql, false),
    };
  } finally {
    database.exec("DROP INDEX benchmark_oversized_only");
  }
}

async function main() {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  const importFrom = (path: string) => import(pathToFileURL(join(sourceRoot, path)).href);
  const [journalModule, persistenceModule, policyModule] = await Promise.all([
    importFrom("apps/server/src/providerDaemon/EventJournal.ts") as Promise<JournalModule>,
    importFrom("apps/server/src/persistence/Layers/Sqlite.ts") as Promise<PersistenceModule>,
    importFrom("packages/shared/src/providerPipelinePolicy.ts") as Promise<
      typeof import("@cafecode/shared/providerPipelinePolicy")
    >,
  ]);
  const tmpRoot = join(checkout, ".task-tmp");
  await mkdir(tmpRoot, { recursive: true });
  const scratch = await mkdtemp(join(tmpRoot, "provider-journal-pressure-"));
  const dbPath = join(scratch, "journal.sqlite");
  try {
    const observer = await monitor();
    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* journalModule.makePersistentProviderDaemonEventJournal({
          capacity,
          ownerKey,
          startupPruneDelayMs: 0,
        });
        yield* journal.startupMaintenance;
        observer.phase("publish");
        const publishStarted = performance.now();
        const publishSamples: number[] = [];
        for (let n = 1; n <= total; n++) {
          const started = performance.now();
          const record = yield* journal.publish(makeEvent(n));
          if (record.cursor !== n) throw new Error("Synthetic journal cursor sequence changed.");
          if (n % 100 === 0) publishSamples.push(performance.now() - started);
          // Both clients get the same periodic opportunity to serve timers and HTTP.
          if (n % 32 === 0)
            yield* Effect.promise(() => new Promise<void>((done) => setImmediate(done)));
        }
        const publishElapsedMs = performance.now() - publishStarted;
        const snapshot = yield* journal.snapshot;
        observer.phase("replay");
        const replayStarted = performance.now();
        let cursor = 1;
        let records = 0;
        let skipped = 0;
        let firstCursor: number | null = null;
        let errorTag: string | null = null;
        const recoveredLifecycle: number[] = [];
        const pageSamples: number[] = [];
        while (
          cursor < snapshot.eventCursor &&
          performance.now() - replayStarted < replayBudgetMs
        ) {
          const started = performance.now();
          const page = yield* Effect.exit(journal.replayPageThrough(cursor, snapshot.eventCursor));
          pageSamples.push(performance.now() - started);
          if (Exit.isFailure(page)) {
            const error = Option.getOrUndefined(Cause.findErrorOption(page.cause));
            errorTag = error?._tag ?? "ReplayFailure";
            break;
          }
          if (page.value.length === 0) break;
          for (const record of page.value) {
            firstCursor ??= record.cursor;
            if (record.cursor <= cursor) throw new Error("Replay cursor stalled or regressed.");
            skipped += record.cursor - cursor - 1;
            if (
              watchCursors.has(record.cursor) &&
              record.event.eventId === EventId.make(`pressure-${record.cursor}`)
            )
              recoveredLifecycle.push(record.cursor);
            cursor = record.cursor;
            records += 1;
          }
          yield* Effect.promise(() => new Promise<void>((done) => setImmediate(done)));
        }
        const replayElapsedMs = performance.now() - replayStarted;

        observer.phase("contention");
        yield* sql`PRAGMA busy_timeout = 150`;
        const locker = new DatabaseSync(dbPath);
        locker.exec("BEGIN IMMEDIATE");
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          locker.exec("ROLLBACK");
        };
        const timer = setTimeout(release, 60);
        const lockStarted = performance.now();
        const lockingWrite = yield* Effect.exit(journal.publish(makeEvent(total + 1))).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              clearTimeout(timer);
              release();
              locker.close();
            }),
          ),
        );
        const contention = {
          elapsedMs: performance.now() - lockStarted,
          writeSucceeded: Exit.isSuccess(lockingWrite),
        };
        observer.phase("indexProbe");
        const probe = new DatabaseSync(dbPath);
        try {
          return {
            publish: {
              elapsedMs: publishElapsedMs,
              eventsPerSecond: (total * 1000) / publishElapsedMs,
              sampledWrites: distribution(publishSamples),
            },
            snapshot,
            replay: {
              elapsedMs: replayElapsedMs,
              replayBudgetMs,
              initialLag: snapshot.eventCursor - 1,
              firstCursor,
              finalCursor: cursor,
              remainingLag: snapshot.eventCursor - cursor,
              records,
              skipped,
              reachedBoundary: cursor === snapshot.eventCursor,
              errorTag,
              pages: distribution(pageSamples),
              recoveredLifecycle,
              expectedLifecycle: [...watchCursors],
            },
            contention,
            indexProbe: probeOversizedSearch(
              probe,
              policyModule.PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
              snapshot.oldestCursor ?? 0,
            ),
          };
        } finally {
          probe.close();
        }
      }).pipe(
        Effect.provide(
          persistenceModule
            .makeSqlitePersistenceLive(dbPath)
            .pipe(Layer.provide(NodeServices.layer)),
        ),
        Effect.provideService(References.MinimumLogLevel, "Warn"),
        Effect.scoped,
      ),
    ).then(
      async (result) => ({ ...result, responsiveness: await observer.finish() }),
      async (error) => {
        await observer.finish();
        throw error;
      },
    );
    console.log(
      JSON.stringify({
        label: args.label,
        node: process.versions.node,
        platform: process.platform,
        events: total,
        capacity,
        ...summary,
      }),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

await main();
