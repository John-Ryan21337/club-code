import {
  EventId,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_LIVENESS_PATH,
  ProviderDaemonHealth,
  ProviderDaemonLeaseRequest,
  ProviderDaemonLeaseResponse,
  ProviderDaemonLiveness,
  ProviderDaemonRpcRequest,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderDaemonEventRecord,
  ProviderRuntimeEvent,
  RuntimeTaskId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { EventEmitter } from "node:events";
import {
  resetProviderPipelineDiagnosticsForTest,
  snapshotProviderPipelineDiagnostics,
} from "@cafecode/shared/providerPipelineDiagnostics";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";

import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionLive } from "../orchestration/Layers/ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBusLive } from "../orchestration/Layers/RuntimeReceiptBus.ts";
import { ProviderRuntimeIngestionService } from "../orchestration/Services/ProviderRuntimeIngestion.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { ProviderAdapterRegistry } from "../provider/Services/ProviderAdapterRegistry.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProviderSupervisorRegistryLive } from "../providerSupervisor/ProviderSupervisorRegistry.ts";
import {
  captureProviderDaemonProcessDiagnostic,
  handleProviderDaemonEventStream,
  providerDaemonActiveRpcLiveness,
  runProviderDaemonServer,
  writeProviderDaemonStreamLine,
  type ProviderDaemonServerOptions,
} from "./ProviderDaemonServer.ts";
import {
  makePersistentProviderDaemonEventJournal,
  type ProviderDaemonPersistentEventJournal,
} from "./EventJournal.ts";
import { ProviderRuntimeInventoryLocalLive } from "./ProviderRuntimeInventory.ts";
import {
  attachProviderDaemonRuntimeEventCursor,
  isProviderDaemonQuarantineGap,
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
} from "./ProviderDaemonRuntimeCursor.ts";
import { readProviderRuntimeIngestionProgress } from "./ProviderRuntimeIngestionProgress.ts";
import { RemoteProviderServiceLive } from "./RemoteProviderService.ts";

const TEST_TOKEN = "provider-daemon-test-token-000000000000000000000000";

const decodeProviderDaemonHealth = Schema.decodeUnknownSync(ProviderDaemonHealth);
const decodeProviderDaemonLiveness = Schema.decodeUnknownSync(ProviderDaemonLiveness);
const decodeProviderRuntimeEventJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderRuntimeEvent),
);
const encodeProviderDaemonHealthJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonHealth),
);
const encodeProviderDaemonLeaseRequestJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonLeaseRequest),
);
const decodeProviderDaemonLeaseResponseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonLeaseResponse),
);
const encodeProviderDaemonRpcRequestJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonRpcRequest),
);

const asEventId = (value: string): EventId => EventId.make(value);

function makeDaemonRecord(cursor: number): ProviderDaemonEventRecord {
  return {
    cursor,
    emittedAt: "2026-08-27T00:00:00.000Z",
    event: {
      eventId: asEventId(`stream-event-${cursor}`),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId: ThreadId.make("thread-stream"),
      createdAt: "2026-08-27T00:00:00.000Z",
      type: "session.started",
      payload: { message: `event-${cursor}` },
    },
  };
}

const startProviderDaemonServerOnEphemeralPort = (
  options: Omit<ProviderDaemonServerOptions, "port">,
) =>
  runProviderDaemonServer({ ...options, port: 0 }).pipe(
    Effect.map((snapshot) => {
      if (snapshot.port === null) {
        throw new Error("Expected provider daemon test server to bind a TCP port.");
      }
      return snapshot.port;
    }),
  );

const mockProviderService = {
  startSession: () => Effect.die("unexpected startSession"),
  sendTurn: () => Effect.die("unexpected sendTurn"),
  steerTurn: () => Effect.die("unexpected steerTurn"),
  interruptTurn: () => Effect.die("unexpected interruptTurn"),
  respondToRequest: () => Effect.die("unexpected respondToRequest"),
  respondToUserInput: () => Effect.die("unexpected respondToUserInput"),
  stopSession: () => Effect.die("unexpected stopSession"),
  restartProviderRuntime: () => Effect.die("unexpected restartProviderRuntime"),
  listSessions: () => Effect.succeed([]),
  listSessionsInventory: () => Effect.succeed({ available: true, sessions: [] }),
  getCapabilities: () => Effect.die("unexpected getCapabilities"),
  getInstanceInfo: () => Effect.die("unexpected getInstanceInfo"),
  rollbackConversation: () => Effect.die("unexpected rollbackConversation"),
  streamEvents: Stream.empty,
} satisfies ProviderServiceShape;

const mockProviderAdapterRegistryLayer = Layer.effect(
  ProviderAdapterRegistry,
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    return {
      getByInstance: () => Effect.die("unexpected getByInstance"),
      getInstanceInfo: () => Effect.die("unexpected getInstanceInfo"),
      listInstances: () => Effect.succeed([ProviderInstanceId.make("codex")]),
      listProviders: () => Effect.succeed([ProviderDriverKind.make("codex")]),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes),
    };
  }),
);

const mockServerSettingsLayer = Layer.succeed(ServerSettingsService, {
  start: Effect.void,
  ready: Effect.void,
  getSettings: Effect.die("unexpected getSettings"),
  readGrokApiCredentials: () => Effect.die("unexpected readGrokApiCredentials"),
  updateSettings: () => Effect.die("unexpected updateSettings"),
  streamChanges: Stream.empty,
});

const makeProviderDaemonServerTestLayer = (providerService: ProviderServiceShape) =>
  Layer.mergeAll(
    Layer.succeed(ProviderService, providerService),
    ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
    mockServerSettingsLayer,
    ProviderSupervisorRegistryLive,
  ).pipe(Layer.provideMerge(SqlitePersistenceMemory));

const providerDaemonServerTestLayer = makeProviderDaemonServerTestLayer(mockProviderService);

// Polls a stream-progress predicate with a bounded deadline so a regression
// fails the test instead of hanging it.
async function waitForStreamProgress(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("timed out waiting for stream progress");
}

function journalRetryProbe() {
  let signaled = false;
  return {
    wait: Effect.promise(() => waitForStreamProgress(() => signaled)),
    layer: Logger.layer([
      Logger.make(({ message }) => {
        if (
          String(message).startsWith("provider daemon journal write delayed; retrying in order")
        ) {
          signaled = true;
        }
      }),
    ]),
  };
}

const testEndpoint = (port: number) => ({
  httpBaseUrl: `http://127.0.0.1:${port}`,
  transport: "tcp" as const,
  token: TEST_TOKEN,
});

function remoteProviderTestLayer(role: "providerDaemon" | "providerSupervisor", port: number) {
  const config = Layer.effect(
    ServerConfig,
    Effect.map(Effect.service(ServerConfig), (base) => ({ ...base, [role]: testEndpoint(port) })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "provider-tail-test-" })));
  return RemoteProviderServiceLive.pipe(
    Layer.provideMerge(config),
    Layer.provideMerge(NodeServices.layer),
    // Give each hop its own client even though both use the same service layer.
    Layer.fresh,
  );
}

function readSuspectedGapCount(): number {
  return readProviderRuntimeIngestionProgress({
    cursor: 0,
    lag: 0,
    newestEventAgeMs: null,
  }).suspectedGapCount;
}

const backendIngestionTestLayer = ProviderRuntimeIngestionLive.pipe(
  Layer.provide(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    ),
  ),
  Layer.provide(OrchestrationProjectionSnapshotQueryLive),
  Layer.provide(RuntimeReceiptBusLive),
  Layer.provide(
    Layer.succeed(RepositoryIdentityResolver, {
      resolve: () => Effect.die("unexpected repository resolution"),
    }),
  ),
  Layer.provide(mockServerSettingsLayer),
);

describe("ProviderDaemonServer", () => {
  it("reports active functional RPC count and oldest age without external reads", () => {
    assert.deepEqual(providerDaemonActiveRpcLiveness(new Map(), 1_000), {
      activeRpcCount: 0,
    });
    assert.deepEqual(
      providerDaemonActiveRpcLiveness(
        new Map([
          [1, 900],
          [2, 750],
        ]),
        1_000,
      ),
      {
        activeRpcCount: 2,
        oldestActiveRpcAgeMs: 250,
      },
    );
  });

  it("waits for the frame callback even when the response never emits drain", async () => {
    class FakeSlowResponse extends EventEmitter {
      writes: string[] = [];
      completeWrite: ((error?: Error | null) => void) | undefined;
      write(line: string, callback: (error?: Error | null) => void): boolean {
        this.writes.push(line);
        this.completeWrite = callback;
        return false;
      }
    }

    const response = new FakeSlowResponse();
    const result = writeProviderDaemonStreamLine(
      response as unknown as Parameters<typeof writeProviderDaemonStreamLine>[0],
      "record\n",
    );
    let settled = false;
    const observed = result.then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => error,
    );
    await Promise.resolve();
    assert.isFalse(settled);
    try {
      response.completeWrite?.();
      await Promise.resolve();
      assert.isTrue(settled);
      assert.deepEqual(response.writes, ["record\n"]);
      assert.equal(response.listenerCount("drain"), 0);
      assert.equal(response.listenerCount("close"), 0);
      assert.equal(response.listenerCount("error"), 0);
    } finally {
      response.emit("close");
      await observed;
    }
  });

  it("rejects a pending daemon event write when the response closes", async () => {
    const closing = Object.assign(new EventEmitter(), { write: () => false });
    const closePromise = writeProviderDaemonStreamLine(
      closing as unknown as Parameters<typeof writeProviderDaemonStreamLine>[0],
      "record\n",
    );
    const closeResult = closePromise.then(
      () => null,
      (error: unknown) => error,
    );
    closing.emit("close");
    const closeError = await closeResult;
    assert.instanceOf(closeError, Error);
    assert.match(closeError.message, /closed before the write completed/u);
    assert.equal(closing.listenerCount("close"), 0);
    assert.equal(closing.listenerCount("error"), 0);
  });

  it.each(["callback", "error", "throw"])("cleans up a failed daemon write (%s)", async (mode) => {
    const cause = new Error("write failed");
    const response = Object.assign(new EventEmitter(), {
      write: (_line: string, callback: (error?: Error | null) => void) => {
        if (mode === "throw") throw cause;
        if (mode === "callback") callback(cause);
        // A native callback error can also be followed by the same error
        // event, before control returns to the promise consumer.
        response.emit("error", cause);
        return false;
      },
    });
    const write = writeProviderDaemonStreamLine(
      response as unknown as Parameters<typeof writeProviderDaemonStreamLine>[0],
      "record\n",
    );

    await expect(write).rejects.toBe(cause);
    expect(response.listenerCount("close")).toBe(0);
    expect(response.listenerCount("error")).toBe(0);
  });

  it("does not write a frame to a response that is already closed", async () => {
    const response = Object.assign(new EventEmitter(), {
      closed: true,
      write: () => {
        throw new Error("unexpected write");
      },
    });
    const write = writeProviderDaemonStreamLine(
      response as unknown as Parameters<typeof writeProviderDaemonStreamLine>[0],
      "record\n",
    );

    await expect(write).rejects.toThrow("closed before the write completed");
    expect(response.listenerCount("close")).toBe(0);
    expect(response.listenerCount("error")).toBe(0);
  });

  it("filters replay/live overlap before it can overflow the finite live queue", async () => {
    class FakeRequest extends EventEmitter {}
    class FakeResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      readonly lines: string[] = [];
      readonly destroyCauses: unknown[] = [];
      writeHead(): void {}
      write(line: string): boolean {
        this.lines.push(line);
        if (this.lines.length === 305) queueMicrotask(() => this.emit("close"));
        return true;
      }
      end(): void {
        this.writableEnded = true;
      }
      destroy(cause?: unknown): void {
        this.destroyed = true;
        this.destroyCauses.push(cause);
        this.emit("close");
      }
    }

    let liveListener: ((record: ProviderDaemonEventRecord) => void) | null = null;
    let replayCallCount = 0;
    const journal = {
      publish: () => Effect.die("unexpected publish"),
      replayAfter: () => Effect.die("unexpected replayAfter"),
      replayPageAfter: () => Effect.die("unexpected replayPageAfter"),
      replayPageThrough: () =>
        Effect.sync(() => {
          replayCallCount += 1;
          if (replayCallCount > 1) return [];
          // These 305 callbacks are the historical records the current replay
          // page will also return. Before boundary filtering they exceeded the
          // finite live queue and disconnected the stream.
          for (let cursor = 1; cursor <= 305; cursor += 1) {
            liveListener?.(makeDaemonRecord(cursor));
          }
          return Array.from({ length: 300 }, (_, index) => makeDaemonRecord(index + 1));
        }),
      subscribe: () => () => undefined,
      subscribeWithReplayBoundary: (listener: (record: ProviderDaemonEventRecord) => void) =>
        Effect.sync(() => {
          liveListener = listener;
          return {
            replayBoundaryCursor: 300,
            unsubscribe: () => {
              liveListener = null;
            },
          };
        }),
      latestCursor: Effect.die("unexpected latestCursor"),
      snapshot: Effect.succeed({
        eventCursor: 300,
        retainedEventCount: 300,
        oldestCursor: 1,
        newestCursor: 300,
      }),
      startupMaintenance: Effect.void,
    } satisfies ProviderDaemonPersistentEventJournal;
    const request = new FakeRequest();
    const response = new FakeResponse();
    let cleanupCount = 0;

    await handleProviderDaemonEventStream(
      request as unknown as Parameters<typeof handleProviderDaemonEventStream>[0],
      response as unknown as Parameters<typeof handleProviderDaemonEventStream>[1],
      journal,
      0,
      (effect) => Effect.runPromise(effect),
      () => {
        cleanupCount += 1;
      },
    );

    expect(response.destroyCauses).toEqual([]);
    expect(response.lines).toHaveLength(305);
    expect(
      response.lines.map((line) => (JSON.parse(line) as ProviderDaemonEventRecord).cursor),
    ).toEqual(Array.from({ length: 305 }, (_, index) => index + 1));
    expect(cleanupCount).toBe(1);
    expect(liveListener).toBeNull();
    expect(request.listenerCount("aborted")).toBe(0);
    expect(response.listenerCount("error")).toBe(0);
    expect(response.listenerCount("close")).toBe(0);
  });

  it.each(["headers", "replay boundary"])("cleans up if %s fails", async (stage) => {
    class FakeRequest extends EventEmitter {}
    class FakeResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      readonly destroyCauses: unknown[] = [];
      writeHead(): void {
        if (stage === "headers") throw new Error("header write failed");
      }
      write(): boolean {
        return true;
      }
      end(): void {
        this.writableEnded = true;
      }
      destroy(cause?: unknown): void {
        this.destroyed = true;
        this.destroyCauses.push(cause);
        this.emit("close");
      }
    }

    const journal = {
      publish: () => Effect.die("unexpected publish"),
      replayAfter: () => Effect.die("unexpected replayAfter"),
      replayPageAfter: () => Effect.die("unexpected replayPageAfter"),
      replayPageThrough: () => Effect.die("unexpected replayPageThrough"),
      subscribe: () => () => undefined,
      subscribeWithReplayBoundary: () => Effect.die(new Error("boundary snapshot failed")),
      latestCursor: Effect.die("unexpected latestCursor"),
      snapshot: Effect.die("unexpected snapshot"),
      startupMaintenance: Effect.void,
    } satisfies ProviderDaemonPersistentEventJournal;
    const request = new FakeRequest();
    const response = new FakeResponse();
    let cleanupCount = 0;

    await handleProviderDaemonEventStream(
      request as unknown as Parameters<typeof handleProviderDaemonEventStream>[0],
      response as unknown as Parameters<typeof handleProviderDaemonEventStream>[1],
      journal,
      0,
      (effect) => Effect.runPromise(effect),
      () => {
        cleanupCount += 1;
      },
    );

    expect(cleanupCount).toBe(1);
    expect(response.destroyed).toBe(true);
    expect(response.destroyCauses).toHaveLength(1);
    expect(response.destroyCauses[0]).toBeInstanceOf(Error);
    expect(request.listenerCount("aborted")).toBe(0);
    expect(response.listenerCount("error")).toBe(0);
    expect(response.listenerCount("close")).toBe(0);
  });

  it("unsubscribes when the response closes during replay-boundary acquisition", async () => {
    class FakeRequest extends EventEmitter {}
    class FakeResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      writeHead(): void {}
      write(): boolean {
        return true;
      }
      end(): void {
        this.writableEnded = true;
      }
      destroy(): void {
        this.destroyed = true;
        this.emit("close");
      }
    }

    let signalBoundaryStarted!: () => void;
    const boundaryStarted = new Promise<void>((resolve) => {
      signalBoundaryStarted = resolve;
    });
    let releaseBoundary!: () => void;
    const boundaryGate = new Promise<void>((resolve) => {
      releaseBoundary = resolve;
    });
    let unsubscribeCount = 0;
    const journal = {
      publish: () => Effect.die("unexpected publish"),
      replayAfter: () => Effect.die("unexpected replayAfter"),
      replayPageAfter: () => Effect.die("unexpected replayPageAfter"),
      replayPageThrough: () => Effect.die("unexpected replayPageThrough"),
      subscribe: () => () => undefined,
      subscribeWithReplayBoundary: () =>
        Effect.promise(async () => {
          signalBoundaryStarted();
          await boundaryGate;
          return {
            replayBoundaryCursor: 0,
            unsubscribe: () => {
              unsubscribeCount += 1;
            },
          };
        }),
      latestCursor: Effect.die("unexpected latestCursor"),
      snapshot: Effect.die("unexpected snapshot"),
      startupMaintenance: Effect.void,
    } satisfies ProviderDaemonPersistentEventJournal;
    const request = new FakeRequest();
    const response = new FakeResponse();
    let cleanupCount = 0;

    const stream = handleProviderDaemonEventStream(
      request as unknown as Parameters<typeof handleProviderDaemonEventStream>[0],
      response as unknown as Parameters<typeof handleProviderDaemonEventStream>[1],
      journal,
      0,
      (effect) => Effect.runPromise(effect),
      () => {
        cleanupCount += 1;
      },
    );

    await boundaryStarted;
    response.emit("close");
    releaseBoundary();
    await stream;

    expect(cleanupCount).toBe(1);
    expect(unsubscribeCount).toBe(1);
    expect(response.writableEnded).toBe(true);
  });

  it("catches a lagging consumer up from the durable journal instead of disconnecting", async () => {
    // Regression for the 2026-11-18 ingestion stall: a Codex command-output
    // flood overflowed the 256-record live queue while the backend was still
    // writing, the daemon disconnected it, and the backend's 500 ms reconnect
    // plus re-replay cycle repeated about once a second. Every live record is
    // already durable, so the stream must page the overflow back from SQLite
    // on the same response, in order, without duplicates.
    class FakeRequest extends EventEmitter {}
    class GatedResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      readonly cursors: number[] = [];
      readonly destroyCauses: unknown[] = [];
      gated = false;
      completeWrite: ((error?: Error | null) => void) | undefined;
      writeHead(): void {}
      write(line: string, callback: (error?: Error | null) => void): boolean {
        this.cursors.push((JSON.parse(line) as ProviderDaemonEventRecord).cursor);
        if (!this.gated) return true;
        this.completeWrite = callback;
        return false;
      }
      release(): void {
        this.gated = false;
        this.completeWrite?.();
        this.completeWrite = undefined;
      }
      end(): void {
        this.writableEnded = true;
      }
      destroy(cause?: unknown): void {
        this.destroyed = true;
        this.destroyCauses.push(cause);
        this.emit("close");
      }
    }

    const burst = PROVIDER_PIPELINE_POLICY.daemonWriterMaxRecords * 3;
    resetProviderPipelineDiagnosticsForTest();

    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* makePersistentProviderDaemonEventJournal({ capacity: 10_000 });
        const services = yield* Effect.context<never>();
        const run = Effect.runPromiseWith(services);
        const publish = (index: number) => run(journal.publish(makeDaemonRecord(index).event));

        for (let index = 1; index <= 5; index += 1) yield* Effect.promise(() => publish(index));

        const request = new FakeRequest();
        const response = new GatedResponse();
        let cleanupCount = 0;
        const stream = handleProviderDaemonEventStream(
          request as unknown as Parameters<typeof handleProviderDaemonEventStream>[0],
          response as unknown as Parameters<typeof handleProviderDaemonEventStream>[1],
          journal,
          0,
          run,
          () => {
            cleanupCount += 1;
          },
        );

        yield* Effect.promise(async () => {
          await waitForStreamProgress(() => response.cursors.length === 5);
          // Stall the consumer, then publish far more than the live queue holds.
          response.gated = true;
          for (let index = 6; index <= 5 + burst; index += 1) await publish(index);
          expect(response.destroyCauses).toEqual([]);
          expect(
            snapshotProviderPipelineDiagnostics().daemonStream.liveOverflowCatchUpCount,
          ).toBeGreaterThanOrEqual(1);
          expect(snapshotProviderPipelineDiagnostics().daemonStream.queuedLiveRecords).toBe(0);

          response.release();
          await waitForStreamProgress(() => response.cursors.length === 5 + burst);
          // After catching up the stream must resume ordinary live delivery.
          await publish(6 + burst);
          await waitForStreamProgress(() => response.cursors.length === 6 + burst);
          response.emit("close");
          await stream;
        });

        expect(response.destroyCauses).toEqual([]);
        expect(response.cursors).toEqual(Array.from({ length: 6 + burst }, (_, i) => i + 1));
        expect(cleanupCount).toBe(1);
        expect(snapshotProviderPipelineDiagnostics().daemonStream.laggingDisconnectCount).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
    );
  });

  it.effect("serves authenticated liveness without reading provider diagnostics", () => {
    let listSessionsCallCount = 0;
    const providerService: ProviderServiceShape = {
      ...mockProviderService,
      listSessions: () =>
        Effect.sync(() => {
          listSessionsCallCount += 1;
          return [];
        }),
    };

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
        runtimeBuildId: "runtime-build-test",
      });

      const unauthenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}${PROVIDER_DAEMON_LIVENESS_PATH}`),
      );
      assert.equal(unauthenticated.status, 401);

      const authenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}${PROVIDER_DAEMON_LIVENESS_PATH}`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const liveness = decodeProviderDaemonLiveness(
        yield* Effect.promise(() => authenticated.json()),
      );

      assert.equal(authenticated.status, 200);
      assert.equal(liveness.ok, true);
      assert.equal(liveness.mode, "provider-daemon");
      assert.equal(liveness.runtimeBuildId, "runtime-build-test");
      assert.equal(liveness.activeRpcCount, 0);
      assert.isUndefined(liveness.oldestActiveRpcAgeMs);
      assert.equal(listSessionsCallCount, 0);
    }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
  });

  it.effect("advertises implemented Codex operations in authenticated health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "test",
      });
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => response.json()));
      assert.deepEqual(health.supportedCodexOperations, [
        "codexThreadAttachments",
        "codexExperimental",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        makeProviderDaemonServerTestLayer({
          ...mockProviderService,
          codexThreadAttachments: () =>
            Effect.die("must not execute an attachment operation during health"),
          codexExperimental: () =>
            Effect.die("must not execute an experimental operation during health"),
        }),
      ),
    ),
  );

  it.effect("rejects unauthenticated health requests and serves authorized health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
        supervisorProcess: {
          status: "spawned",
          pid: process.pid,
          httpBaseUrl: "http://provider-supervisor.local",
          transport: "ipc",
          socketPath: "/tmp/provider-supervisor.sock",
          leaseId: "lease-000000000000000000000000000",
          markerPath: "/tmp/provider-supervisor.json",
          appVersion: "0.0.0-test",
          protocolVersion: 1,
          adoptedExistingProcess: false,
          durationMs: 12.34,
        },
      });

      const unauthenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`),
      );
      assert.equal(unauthenticated.status, 401);

      const authenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => authenticated.json()));

      assert.equal(authenticated.status, 200);
      assert.equal(health.ok, true);
      assert.deepEqual(health.supportedCodexOperations, []);
      assert.equal(health.mode, "provider-daemon");
      assert.equal(health.protocolVersion, 1);
      assert.equal(health.activeSessionCount, 0);
      assert.equal(health.configuredInstanceCount, 1);
      assert.equal(health.supervisor?.sessionCount, 0);
      assert.equal(health.supervisorProcess?.status, "spawned");
      assert.equal(health.supervisorProcess?.appVersion, "0.0.0-test");
      assert.equal(health.supervisorProcess?.protocolVersion, 1);
      assert.equal(health.supervisorProcess?.leaseId, "lease-000000000000000000000000000");
      assert.isDefined(health.pipelineDiagnostics);
      assert.equal(health.pipelineDiagnostics?.daemonStream.activeStreamCount, 0);
      assert.notInclude(encodeProviderDaemonHealthJson(health), TEST_TOKEN);
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("serves only the authenticated journal cursor without reading sessions", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "test",
      });
      const url = `http://127.0.0.1:${port}${PROVIDER_DAEMON_HEALTH_PATH}?cursorOnly=1`;
      const unauthenticated = yield* Effect.promise(() => fetch(url));
      assert.equal(unauthenticated.status, 401);
      const authenticated = yield* Effect.promise(() =>
        fetch(url, { headers: { authorization: `Bearer ${TEST_TOKEN}` } }),
      );
      assert.equal(authenticated.status, 200);
      const body = yield* Effect.promise(() => authenticated.json());
      assert.deepEqual(body, { eventCursor: 0 });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        makeProviderDaemonServerTestLayer({
          ...mockProviderService,
          listSessions: () => Effect.die("cursor-only health must not read provider sessions"),
        }),
      ),
    ),
  );

  it.effect("serves role-aware provider supervisor health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        mode: "provider-supervisor",
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
      });

      const authenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => authenticated.json()));

      assert.equal(authenticated.status, 200);
      assert.equal(health.ok, true);
      assert.equal(health.mode, "provider-supervisor");
      assert.equal(health.protocolVersion, 1);
      assert.equal(health.activeSessionCount, 0);
      assert.equal(health.configuredInstanceCount, 1);
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("denies RPC access to health-only lease tokens", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const leaseResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/leases`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonLeaseRequestJson({
            clientKind: "test",
            capabilities: ["health"],
          }),
        }),
      );
      const lease = decodeProviderDaemonLeaseResponseJson(
        yield* Effect.promise(() => leaseResponse.text()),
      );

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${lease.token}`,
          },
        }),
      );
      assert.equal(healthResponse.status, 200);

      const rpcResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${lease.token}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "stopSession",
            commandId: "command-000000000000000000000000000",
            payload: {
              threadId: ThreadId.make("thread-1"),
            },
          }),
        }),
      );
      assert.equal(rpcResponse.status, 401);
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("records RPC and command failure diagnostics in health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const rpcResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "stopSession",
            commandId: "command-failure-0000000000000000000",
            payload: {
              threadId: ThreadId.make("thread-1"),
            },
          }),
        }),
      );
      assert.equal(rpcResponse.status, 400);

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));

      assert.equal(health.failedCommandCount, 1);
      assert.equal(health.runningCommandCount, 0);
      assert.equal(health.persistence?.sqliteBusyTimeoutMs, 15_000);
      assert.equal(
        health.recentFailedCommands?.[0]?.errorTag,
        "ProviderDaemonCommandExecutionFailed",
      );
      assert.equal(health.rpc?.failedRpcCount, 1);
      assert.equal(health.rpc?.recentFailures?.[0]?.tag, "ProviderDaemonCommandExecutionFailed");
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("exposes recent completed command summaries without prompt text in health", () => {
    const successfulSendTurnLayer = Layer.succeed(ProviderService, {
      ...mockProviderService,
      sendTurn: (input) =>
        Effect.succeed({
          threadId: input.threadId,
          turnId: TurnId.make("turn-success"),
          resumeCursor: {
            threadId: "provider-thread-success",
          },
        }),
    } satisfies ProviderServiceShape);
    const layer = Layer.mergeAll(
      successfulSendTurnLayer,
      ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
      mockServerSettingsLayer,
      ProviderSupervisorRegistryLive,
    ).pipe(Layer.provideMerge(SqlitePersistenceMemory));

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const rpcResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "sendTurn",
            commandId: "command-success-0000000000000000000",
            payload: {
              threadId: ThreadId.make("thread-1"),
              input: "prompt text must not be exposed by command diagnostics",
              attachments: [],
            },
          }),
        }),
      );
      assert.equal(rpcResponse.status, 200);

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));
      const completed = health.recentCompletedCommands?.[0];

      assert.equal(health.completedCommandCount, 1);
      assert.equal(completed?.method, "sendTurn");
      assert.equal(completed?.status, "completed");
      assert.equal(typeof completed?.durationMs, "number");
      assert.deepEqual(completed?.requestSummary, {
        method: "sendTurn",
        commandId: "command-success-0000000000000000000",
        threadId: "thread-1",
        inputByteLength: 54,
        attachmentCount: 0,
      });
      assert.deepEqual(completed?.responseSummary, {
        ok: true,
        threadId: "thread-1",
        turnId: "turn-success",
        hasResumeCursor: true,
        resumeCursorThreadId: "provider-thread-success",
      });
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("exposes recent process diagnostics with stack traces in health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const diagnosticError = new Error("process diagnostic test error");
      captureProviderDaemonProcessDiagnostic("manual", diagnosticError, "test");

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));
      const diagnostic = health.processDiagnostics?.recent.find(
        (entry) => entry.diagnostics.message === "process diagnostic test error",
      );

      assert.isDefined(diagnostic);
      assert.equal(diagnostic?.kind, "manual");
      assert.equal(diagnostic?.origin, "test");
      assert.include(diagnostic?.diagnostics.stack ?? "", "process diagnostic test error");
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("exposes provider turn timing diagnostics in health", () =>
    Effect.gen(function* () {
      let releaseRuntimeEvents!: (events: ReadonlyArray<ProviderRuntimeEvent>) => void;
      const runtimeEvents = new Promise<ReadonlyArray<ProviderRuntimeEvent>>((resolve) => {
        releaseRuntimeEvents = resolve;
      });
      const streamingProviderServiceLayer = Layer.succeed(ProviderService, {
        ...mockProviderService,
        streamEvents: Stream.fromEffect(Effect.promise(() => runtimeEvents)).pipe(
          Stream.flatMap(Stream.fromIterable),
          Stream.concat(Stream.never),
        ),
      } satisfies ProviderServiceShape);
      const layer = Layer.mergeAll(
        streamingProviderServiceLayer,
        ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
        mockServerSettingsLayer,
        ProviderSupervisorRegistryLive,
      ).pipe(Layer.provideMerge(SqlitePersistenceMemory));
      let signalCompletedEventJournaled!: () => void;
      const completedEventJournaled = new Promise<void>((resolve) => {
        signalCompletedEventJournaled = resolve;
      });

      yield* Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          onRuntimeEventJournaled: (event) => {
            if (event.eventId === asEventId("evt-timing-completed")) {
              signalCompletedEventJournaled();
            }
          },
        });

        const threadId = ThreadId.make("thread-timing");
        const turnId = TurnId.make("turn-timing");
        const base = {
          provider: ProviderDriverKind.make("codex"),
          threadId,
          turnId,
        } as const;

        releaseRuntimeEvents([
          {
            ...base,
            eventId: asEventId("evt-timing-accepted"),
            type: "task.progress",
            createdAt: "2026-01-01T00:00:00.000Z",
            payload: {
              taskId: RuntimeTaskId.make("codex-turn-start:turn-timing"),
              description: "Codex app-server accepted turn/start.",
              usage: {
                model: "gpt-5.3-codex",
                effort: "xhigh",
                promptByteLength: 42,
              },
            },
            raw: {
              source: "codex.app-server.notification",
              method: "codex.turnStart/accepted",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-started"),
            type: "turn.started",
            createdAt: "2026-01-01T00:00:01.000Z",
            payload: {},
            raw: {
              source: "codex.app-server.notification",
              method: "turn/started",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-retry"),
            type: "runtime.warning",
            createdAt: "2026-01-01T00:00:02.000Z",
            payload: {
              message: "Reconnecting... 5/5",
              detail: {
                willRetry: true,
                error: {
                  message: "Reconnecting... 5/5",
                  additionalDetails:
                    "stream disconnected before completion: websocket closed by server before response.completed",
                },
              },
            },
            raw: {
              source: "codex.app-server.notification",
              method: "error",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-fallback"),
            type: "runtime.warning",
            createdAt: "2026-01-01T00:00:03.000Z",
            payload: {
              message: "Falling back from WebSockets to HTTPS transport.",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "warning",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-delta"),
            type: "content.delta",
            createdAt: "2026-01-01T00:00:05.000Z",
            payload: {
              streamKind: "assistant_text",
              delta: "yes",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "item/agentMessage/delta",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-delta-2"),
            type: "content.delta",
            createdAt: "2026-01-01T00:00:06.000Z",
            payload: {
              streamKind: "assistant_text",
              delta: " done",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "item/agentMessage/delta",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-completed"),
            type: "turn.completed",
            createdAt: "2026-01-01T00:00:07.000Z",
            payload: {
              state: "completed",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "turn/completed",
              payload: {},
            },
          },
        ] satisfies ReadonlyArray<ProviderRuntimeEvent>);
        yield* Effect.promise(() => completedEventJournaled);

        const healthResponse = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
            headers: {
              authorization: `Bearer ${TEST_TOKEN}`,
            },
          }),
        );
        const health = decodeProviderDaemonHealth(
          yield* Effect.promise(() => healthResponse.json()),
        );
        const timing = health.runtimeEvents?.recentTurnTimings[0];

        assert.equal(timing?.threadId, "thread-timing");
        assert.equal(timing?.turnId, "turn-timing");
        assert.equal(timing?.acceptedToTurnStartedMs, 1000);
        assert.equal(timing?.acceptedToFirstAssistantDeltaMs, 5000);
        assert.equal(timing?.acceptedToTurnCompletedMs, 7000);
        assert.equal(timing?.lastAssistantDeltaAt, "2026-01-01T00:00:06.000Z");
        assert.equal(timing?.firstAssistantDeltaTextBytes, 3);
        assert.equal(timing?.assistantDeltaCount, 2);
        assert.equal(timing?.assistantDeltaTextBytes, 8);
        assert.equal(timing?.largestAssistantDeltaTextBytes, 5);
        assert.equal(timing?.maxAssistantDeltaGapMs, 1000);
        assert.equal(timing?.transportRetryCount, 1);
        assert.equal(timing?.responseStreamDisconnectedCount, 1);
        assert.equal(timing?.runtimeWarningCount, 2);
        assert.equal(timing?.httpFallbackAt, "2026-01-01T00:00:03.000Z");
        assert.equal(timing?.model, "gpt-5.3-codex");
        assert.equal(timing?.effort, "xhigh");
        assert.equal(timing?.inputByteLength, 42);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("keeps journaling runtime events after one malformed event", () =>
    Effect.gen(function* () {
      let releaseRuntimeEvents!: (events: ReadonlyArray<ProviderRuntimeEvent>) => void;
      const runtimeEvents = new Promise<ReadonlyArray<ProviderRuntimeEvent>>((resolve) => {
        releaseRuntimeEvents = resolve;
      });
      const streamingProviderServiceLayer = Layer.succeed(ProviderService, {
        ...mockProviderService,
        streamEvents: Stream.fromEffect(Effect.promise(() => runtimeEvents)).pipe(
          Stream.flatMap(Stream.fromIterable),
          Stream.concat(Stream.never),
        ),
      } satisfies ProviderServiceShape);
      const layer = Layer.mergeAll(
        streamingProviderServiceLayer,
        ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
        mockServerSettingsLayer,
        ProviderSupervisorRegistryLive,
      ).pipe(Layer.provideMerge(SqlitePersistenceMemory));
      let signalValidEventJournaled!: () => void;
      const validEventJournaled = new Promise<void>((resolve) => {
        signalValidEventJournaled = resolve;
      });

      yield* Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          onRuntimeEventJournaled: (event) => {
            if (event.eventId === asEventId("evt-journal-after-malformed")) {
              signalValidEventJournaled();
            }
          },
        });

        // This intentionally invalid object models a provider protocol or
        // serialization edge case at the journal boundary. The daemon must log
        // and discard it without killing the long-lived event bridge; otherwise
        // later valid provider output never reaches the backend/UI projections.
        const malformedEvent = {
          type: "turn.completed",
          provider: ProviderDriverKind.make("codex"),
          threadId: ThreadId.make("thread-journal-resilience"),
          createdAt: "2026-01-01T00:00:00.000Z",
        } as unknown as ProviderRuntimeEvent;

        const validEvent: ProviderRuntimeEvent = {
          type: "turn.completed",
          eventId: asEventId("evt-journal-after-malformed"),
          provider: ProviderDriverKind.make("codex"),
          threadId: ThreadId.make("thread-journal-resilience"),
          turnId: TurnId.make("turn-journal-resilience"),
          createdAt: "2026-01-01T00:00:01.000Z",
          payload: {
            state: "completed",
          },
        };
        releaseRuntimeEvents([malformedEvent, validEvent]);
        yield* Effect.promise(() => validEventJournaled);

        const healthResponse = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
            headers: {
              authorization: `Bearer ${TEST_TOKEN}`,
            },
          }),
        );
        const health = decodeProviderDaemonHealth(
          yield* Effect.promise(() => healthResponse.json()),
        );

        assert.isAtLeast(health.eventCursor, 1);
        assert.isAbove(health.journalRetention?.rowLimit ?? 0, 0);
        assert.isAbove(health.journalRetention?.byteLimit ?? 0, 0);
        assert.isAbove(health.journalRetention?.retainedBytes ?? 0, 0);
        assert.equal(
          health.runtimeEvents?.recentTurnTimings[0]?.threadId,
          "thread-journal-resilience",
        );
        assert.equal(health.runtimeEvents?.recentTurnTimings[0]?.turnId, "turn-journal-resilience");
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("holds the head event during a transient SQLite append failure", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const observed: EventId[] = [];
      const retry = journalRetryProbe();
      const layer = makeProviderDaemonServerTestLayer({
        ...mockProviderService,
        streamEvents: Stream.fromEffectRepeat(Queue.take(queue)),
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TEMP TRIGGER fail_head_append
          BEFORE INSERT ON provider_daemon_events
          WHEN json_extract(NEW.event_json, '$.eventId') = 'stream-event-1'
          BEGIN
            SELECT RAISE(FAIL, 'fixture append failure');
          END
        `;
        yield* startProviderDaemonServerOnEphemeralPort({
          token: TEST_TOKEN,
          version: "0.0.0-test",
          onRuntimeEventJournaled: (event) => observed.push(event.eventId),
        });
        yield* Queue.offerAll(queue, [makeDaemonRecord(1).event, makeDaemonRecord(2).event]);
        yield* retry.wait;
        assert.deepEqual(observed, []);
        assert.deepEqual(yield* sql`SELECT cursor FROM provider_daemon_events`, []);

        yield* sql`DROP TRIGGER fail_head_append`;
        yield* TestClock.adjust("250 millis");
        yield* Effect.promise(() => waitForStreamProgress(() => observed.length === 2));
        assert.deepEqual(observed, [asEventId("stream-event-1"), asEventId("stream-event-2")]);
        const rows = yield* sql`SELECT cursor FROM provider_daemon_events ORDER BY cursor`;
        assert.lengthOf(rows, 2);
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provide(retry.layer));
    }),
  );

  it("checkpoints a quarantined supervisor tail through both event streams with no later events", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const supervisorPort = yield* startProviderDaemonServerOnEphemeralPort({
          mode: "provider-supervisor",
          token: TEST_TOKEN,
          version: "0.0.0-test",
        });
        const [poison] = yield* sql<{ cursor: number }>`
          INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
          VALUES ('provider-supervisor', '2026-08-27T00:00:00.000Z', '{"secret":"fixture-tail-private"')
          RETURNING cursor
        `;
        const beforeGapCount = readSuspectedGapCount();

        yield* Effect.gen(function* () {
          const supervisor = testEndpoint(supervisorPort);
          const daemonPort = yield* startProviderDaemonServerOnEphemeralPort({
            token: TEST_TOKEN,
            version: "0.0.0-test",
            supervisorProcess: {
              status: "spawned",
              pid: process.pid,
              httpBaseUrl: supervisor.httpBaseUrl,
              transport: supervisor.transport,
              markerPath: "unused-test-marker",
              appVersion: "0.0.0-test",
              protocolVersion: 1,
              adoptedExistingProcess: false,
              durationMs: 1,
            },
          });

          yield* Effect.gen(function* () {
            const ingestion = yield* ProviderRuntimeIngestionService;
            yield* ingestion.start();

            // Only the idle checkpoint writers can persist a single receipt.
            const readCheckpoints = sql<{ projector: string; cursor: number }>`
              SELECT projector, last_applied_sequence AS cursor
              FROM projection_state
              WHERE projector IN (
                ${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR},
                ${PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR}
              )
              ORDER BY projector
            `;
            const checkpoints = yield* Effect.promise(() =>
              vi.waitFor(
                async () => {
                  const rows = await Effect.runPromise(readCheckpoints);
                  expect(rows).toHaveLength(2);
                  return rows;
                },
                { timeout: 4_000 },
              ),
            );
            const rows = yield* sql<{ cursor: number; owner: string; eventJson: string }>`
              SELECT cursor, owner_key AS owner, event_json AS "eventJson"
              FROM provider_daemon_events
              ORDER BY cursor
            `;
            const [source, forwarded] = rows;
            expect(rows).toHaveLength(2);
            expect(source?.owner).toBe("provider-supervisor");
            expect(source?.cursor).toBe(poison?.cursor);
            expect(forwarded?.owner).toBe("provider-daemon");
            expect(forwarded?.eventJson).toBe(source?.eventJson);
            expect(source?.eventJson).not.toContain("fixture-tail-private");
            expect(
              isProviderDaemonQuarantineGap(decodeProviderRuntimeEventJson(source?.eventJson)),
            ).toBe(true);
            expect(checkpoints).toEqual([
              { projector: PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR, cursor: forwarded?.cursor },
              { projector: PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR, cursor: source?.cursor },
            ]);
            expect(readSuspectedGapCount()).toBe(beforeGapCount + 1);
          }).pipe(
            Effect.scoped,
            Effect.provide(
              backendIngestionTestLayer.pipe(
                Layer.provide(remoteProviderTestLayer("providerDaemon", daemonPort)),
              ),
            ),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(remoteProviderTestLayer("providerSupervisor", supervisorPort)),
        );
      }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
    );
  });

  it.effect("checkpoints durable supervisor coverage while a later daemon append waits", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const observed: EventId[] = [];
      const retry = journalRetryProbe();
      const layer = makeProviderDaemonServerTestLayer({
        ...mockProviderService,
        streamEvents: Stream.fromEffectRepeat(Queue.take(queue)),
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TEMP TRIGGER fail_next_append
          BEFORE INSERT ON provider_daemon_events
          WHEN json_extract(NEW.event_json, '$.eventId') = 'stream-event-2'
          BEGIN
            SELECT RAISE(FAIL, 'fixture append failure');
          END
        `;
        yield* startProviderDaemonServerOnEphemeralPort({
          token: TEST_TOKEN,
          version: "0.0.0-test",
          supervisorProcess: {
            status: "spawned",
            pid: process.pid,
            httpBaseUrl: "http://127.0.0.1:1",
            transport: "tcp",
            markerPath: "unused-test-marker",
            appVersion: "0.0.0-test",
            protocolVersion: 1,
            adoptedExistingProcess: false,
            durationMs: 1,
          },
          onRuntimeEventJournaled: (event) => observed.push(event.eventId),
        });
        yield* Queue.offerAll(queue, [
          attachProviderDaemonRuntimeEventCursor(makeDaemonRecord(1).event, 101),
          attachProviderDaemonRuntimeEventCursor(makeDaemonRecord(2).event, 102),
        ]);
        yield* retry.wait;
        const readCheckpoint = sql<{ readonly cursor: number }>`
          SELECT last_applied_sequence AS cursor
          FROM projection_state
          WHERE projector = ${PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR}
        `;
        assert.deepEqual(yield* readCheckpoint, []);
        yield* TestClock.adjust("500 millis");
        assert.equal((yield* readCheckpoint)[0]?.cursor, 101);
        assert.deepEqual(observed, [asEventId("stream-event-1")]);
        assert.lengthOf(yield* sql`SELECT cursor FROM provider_daemon_events`, 1);

        yield* sql`DROP TRIGGER fail_next_append`;
        yield* TestClock.adjust("500 millis");
        assert.equal((yield* readCheckpoint)[0]?.cursor, 102);
        assert.deepEqual(observed, [asEventId("stream-event-1"), asEventId("stream-event-2")]);
        assert.lengthOf(yield* sql`SELECT cursor FROM provider_daemon_events`, 2);
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provide(retry.layer));
    }),
  );

  it.effect("retries the same supervisor checkpoint and flushes the remaining cursor", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const observed: EventId[] = [];
      const retry = journalRetryProbe();
      const layer = makeProviderDaemonServerTestLayer({
        ...mockProviderService,
        streamEvents: Stream.fromEffectRepeat(Queue.take(queue)),
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TEMP TRIGGER fail_supervisor_checkpoint
          BEFORE INSERT ON projection_state
          WHEN NEW.projector = 'provider-supervisor-runtime-ingestion'
            AND NEW.last_applied_sequence = 132
          BEGIN
            SELECT RAISE(FAIL, 'fixture checkpoint failure');
          END
        `;
        yield* startProviderDaemonServerOnEphemeralPort({
          token: TEST_TOKEN,
          version: "0.0.0-test",
          supervisorProcess: {
            status: "spawned",
            pid: process.pid,
            httpBaseUrl: "http://127.0.0.1:1",
            transport: "tcp",
            markerPath: "unused-test-marker",
            appVersion: "0.0.0-test",
            protocolVersion: 1,
            adoptedExistingProcess: false,
            durationMs: 1,
          },
          onRuntimeEventJournaled: (event) => observed.push(event.eventId),
        });
        const source = Array.from({ length: 34 }, (_, index) =>
          attachProviderDaemonRuntimeEventCursor(makeDaemonRecord(index + 1).event, index + 101),
        );
        yield* Queue.offerAll(queue, source);
        yield* retry.wait;
        assert.deepEqual(
          observed,
          source.slice(0, 31).map((event) => event.eventId),
        );
        assert.lengthOf(yield* sql`SELECT cursor FROM provider_daemon_events`, 32);

        yield* sql`DROP TRIGGER fail_supervisor_checkpoint`;
        yield* TestClock.adjust("250 millis");
        yield* Effect.promise(() => waitForStreamProgress(() => observed.length === source.length));
        const readCheckpoint = sql<{ readonly cursor: number }>`
          SELECT last_applied_sequence AS cursor
          FROM projection_state
          WHERE projector = ${PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR}
        `;
        assert.equal((yield* readCheckpoint)[0]?.cursor, 132);
        yield* TestClock.adjust("500 millis");
        assert.equal((yield* readCheckpoint)[0]?.cursor, 134);
        assert.deepEqual(
          observed,
          source.map((event) => event.eventId),
        );
        assert.lengthOf(yield* sql`SELECT cursor FROM provider_daemon_events`, 34);
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provide(retry.layer));
    }),
  );
});
