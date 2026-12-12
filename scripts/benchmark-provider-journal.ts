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
  ProviderInstanceId,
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

interface RetentionSnapshot {
  readonly pendingPublishCount: number;
  readonly durableAcknowledgedThrough: number;
  readonly disposablePrunedCount: number;
}

interface Journal {
  readonly startupMaintenance: Effect.Effect<void>;
  readonly snapshot: Effect.Effect<JournalSnapshot>;
  readonly retentionSnapshot?: Effect.Effect<RetentionSnapshot>;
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
    "legacy-events": { type: "boolean", default: false },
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
const providerInstanceId = ProviderInstanceId.make("codex");
const targetThread = ThreadId.make("synthetic-focus-thread");
const targetTurn = TurnId.make("synthetic-focus-turn");
const targetItem = RuntimeItemId.make("synthetic-assistant-item");

function makeEvent(seq: number): ProviderRuntimeEvent {
  const target = seq === 1 || watchCursors.has(seq);
  const lane = seq % 16;
  const commandOutput = !target && lane === 0;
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
    ...(commandOutput && !args["legacy-events"]
      ? {
          providerInstanceId,
          raw: {
            source: "codex.app-server.notification",
            method: "item/commandExecution/outputDelta",
            payload: {
              threadId: "native-synthetic-thread",
              turnId: "native-synthetic-turn",
              itemId: base.itemId,
            },
          },
        }
      : {}),
    type: "content.delta",
    payload: {
      streamKind: commandOutput ? "command_output" : "assistant_text",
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

function matchesTarget(record: JournalRecord): boolean {
  const expected = makeEvent(record.cursor);
  const { event } = record;
  const payload: Readonly<Record<string, unknown>> = event.payload;
  return (
    event.eventId === expected.eventId &&
    event.type === expected.type &&
    event.threadId === expected.threadId &&
    event.turnId === expected.turnId &&
    event.itemId === expected.itemId &&
    Object.entries(expected.payload).every(([key, value]) => payload[key] === value)
  );
}

const waitForPressure = (snapshot: Effect.Effect<RetentionSnapshot>) =>
  Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep("500 millis");
      const retention = yield* snapshot;
      if (retention.pendingPublishCount > 0) return retention;
    }
  });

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
  const sample = (query: string, params: (after: number) => ReadonlyArray<string | number>) => {
    const explain = database.prepare(`EXPLAIN QUERY PLAN ${query}`);
    const queryStatement = database.prepare(query);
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
  const params = (after: number) => [ownerKey, after, maximumBytes];
  const withoutBenchmarkIndex = sample(sql, params);
  const startedAt = performance.now();
  database.exec(`CREATE INDEX benchmark_oversized_only ON provider_daemon_events(owner_key, cursor)
    WHERE length(event_json) > ${maximumBytes}`);
  const indexBuildMs = performance.now() - startedAt;
  let legacyIndexed;
  try {
    legacyIndexed = {
      withBoundThreshold: sample(sql, params),
      withLiteralThreshold: sample(literalSql, (after) => [ownerKey, after]),
    };
  } finally {
    database.exec("DROP INDEX benchmark_oversized_only");
  }
  const hasMetadata =
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE name = 'provider_daemon_journal_records'")
      .get() !== undefined;
  const maxCursor = database
    .prepare("SELECT MAX(cursor) AS cursor FROM provider_daemon_events WHERE owner_key = ?")
    .get(ownerKey)?.cursor;
  const metadataSql = `SELECT events.cursor, events.emitted_at AS "emittedAt", events.event_json AS "eventJson"
    FROM provider_daemon_journal_records AS metadata
    JOIN provider_daemon_events AS events ON events.cursor = metadata.cursor
    WHERE metadata.owner_key = ? AND metadata.cursor > ? AND metadata.cursor <= ?
      AND metadata.encoded_bytes > ${maximumBytes}
    ORDER BY metadata.cursor LIMIT 1`;
  const metadataParams = (after: number) => [ownerKey, after, Number(maxCursor)];
  return {
    withoutBenchmarkIndex,
    indexBuildMs,
    ...legacyIndexed,
    currentMetadata: hasMetadata
      ? {
          normal: sample(metadataSql, metadataParams),
          forcedScan: sample(
            metadataSql.replace("AS metadata", "AS metadata NOT INDEXED"),
            metadataParams,
          ),
        }
      : null,
  };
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
  const observer = await monitor();
  let scratch: string | undefined;
  let reported = false;
  try {
    scratch = await mkdtemp(join(tmpRoot, "provider-journal-pressure-"));
    const dbPath = join(scratch, "journal.sqlite");
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* journalModule.makePersistentProviderDaemonEventJournal({
          capacity,
          ownerKey,
          startupPruneDelayMs: 0,
        });
        yield* journal.startupMaintenance;

        // A separate fixture receipt records observed progress in the same transaction
        // as the production projection cursor that the retention policy reads.
        if (journal.retentionSnapshot) {
          yield* sql`CREATE TABLE benchmark_replay_receipts (
            cursor INTEGER PRIMARY KEY,
            delivered_record_count INTEGER NOT NULL
          )`;
        }
        const acknowledge = (cursor: number, delivered: number) =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO benchmark_replay_receipts VALUES (${cursor}, ${delivered})`;
              yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
                VALUES ('provider-daemon-runtime-ingestion', ${cursor}, '2026-12-12T00:00:00.000Z')
                ON CONFLICT(projector) DO UPDATE SET
                  last_applied_sequence = excluded.last_applied_sequence,
                  updated_at = excluded.updated_at`;
            }),
          );

        let published = 0;
        let publishElapsedMs = 0;
        const publishSamples: number[] = [];
        const publishRemaining = Effect.gen(function* () {
          for (let n = published + 1; n <= total; n++) {
            const started = performance.now();
            const record = yield* journal.publish(makeEvent(n));
            if (record.cursor !== n) throw new Error("Synthetic journal cursor sequence changed.");
            if (n === 1 && journal.retentionSnapshot) yield* acknowledge(1, 1);
            published = n;
            if (n % 100 === 0) publishSamples.push(performance.now() - started);
            // Both clients get the same periodic opportunity to serve timers and HTTP.
            if (n % 32 === 0)
              yield* Effect.promise(() => new Promise<void>((done) => setImmediate(done)));
          }
          return null;
        });
        let cursor = 1;
        let records = 0;
        let skipped = 0;
        let elapsedReplayMs = 0;
        let initialLag: number | null = null;
        let firstCursor: number | null = null;
        let errorTag: string | null = null;
        let snapshot = yield* journal.snapshot;
        let pausedForPressure = false;
        const recoveredLifecycle: number[] = [];
        const pageSamples: number[] = [];
        const pressureEpisodes: Array<{
          readonly admitted: number;
          readonly snapshot: JournalSnapshot;
          readonly retention: RetentionSnapshot;
        }> = [];
        do {
          observer.phase("publish");
          const publishStarted = performance.now();
          const retention = journal.retentionSnapshot
            ? yield* Effect.raceFirst(publishRemaining, waitForPressure(journal.retentionSnapshot))
            : yield* publishRemaining;
          publishElapsedMs += performance.now() - publishStarted;
          snapshot = yield* journal.snapshot;
          pausedForPressure = retention !== null;
          if (retention) pressureEpisodes.push({ admitted: published, snapshot, retention });
          initialLag ??= snapshot.eventCursor - cursor;

          observer.phase("replay");
          const previousCursor = cursor;
          const replayStarted = performance.now();
          while (
            cursor < snapshot.eventCursor &&
            elapsedReplayMs + performance.now() - replayStarted < replayBudgetMs
          ) {
            const started = performance.now();
            const page = yield* Effect.exit(
              journal.replayPageThrough(cursor, snapshot.eventCursor),
            );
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
              if (watchCursors.has(record.cursor)) {
                if (!matchesTarget(record)) throw new Error("Watched replay event changed.");
                recoveredLifecycle.push(record.cursor);
              }
              cursor = record.cursor;
              records += 1;
            }
            yield* Effect.promise(() => new Promise<void>((done) => setImmediate(done)));
          }
          elapsedReplayMs += performance.now() - replayStarted;
          if (journal.retentionSnapshot && cursor > previousCursor && errorTag === null) {
            yield* acknowledge(cursor, records + 1);
          }
          if (errorTag !== null || cursor === previousCursor || elapsedReplayMs >= replayBudgetMs) {
            break;
          }
        } while (pausedForPressure);

        const retention = journal.retentionSnapshot ? yield* journal.retentionSnapshot : null;
        let contention: { readonly elapsedMs: number; readonly writeSucceeded: boolean } | null =
          null;
        if (published === total && (retention === null || cursor === snapshot.eventCursor)) {
          observer.phase("contention");
          yield* sql`PRAGMA busy_timeout = 150`;
          const locker = new DatabaseSync(dbPath);
          try {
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
                }),
              ),
            );
            contention = {
              elapsedMs: performance.now() - lockStarted,
              writeSucceeded: Exit.isSuccess(lockingWrite),
            };
          } finally {
            locker.close();
          }
        }
        observer.phase("indexProbe");
        const probe = new DatabaseSync(dbPath);
        try {
          return {
            publish: {
              elapsedMs: publishElapsedMs,
              admitted: published,
              eventsPerSecond: (published * 1000) / publishElapsedMs,
              sampledWrites: distribution(publishSamples),
            },
            snapshot,
            retention,
            pressureEpisodes,
            replay: {
              elapsedMs: elapsedReplayMs,
              replayBudgetMs,
              initialLag,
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
        Effect.tap((summary) =>
          Effect.promise(async () => {
            const responsiveness = await observer.finish();
            console.log(
              JSON.stringify({
                label: args.label,
                node: process.versions.node,
                deno: process.versions.deno ?? null,
                platform: process.platform,
                events: total,
                capacity,
                legacyEvents: args["legacy-events"],
                ...summary,
                responsiveness,
              }),
            );
            reported = true;
          }),
        ),
        Effect.provide(
          persistenceModule
            .makeSqlitePersistenceLive(dbPath)
            .pipe(Layer.provide(NodeServices.layer)),
        ),
        Effect.provideService(References.MinimumLogLevel, "Error"),
        Effect.scoped,
      ),
    );
  } finally {
    if (!reported) await observer.finish();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

await main();
